# IEFMS on Azure: everything the local stack stands in for.
#
#   local stand-in            Azure resource here
#   postgres container    ->  Azure Database for PostgreSQL Flexible Server, PRIVATE (inside the virtual network)
#   azurite               ->  Storage account + blob container for attachments
#   api / web containers  ->  Azure Container Apps in the virtual network (web public, api internal)
#   migrate job           ->  Container Apps Job (manual trigger, run per rehearsal / cut-over)
#   functions container   ->  Azure Functions, Flex Consumption plan (Linux, Node 22), virtual network integration
#   Prometheus / logs     ->  Log Analytics workspace (+ Azure Monitor managed Prometheus if wanted)
#   .env / k8s Secret     ->  Key Vault, read through managed identities (no passwords in configuration)
#
# Validated with `terraform validate` in CI. It has not been applied to a subscription.

locals {
  name = "${var.prefix}-${var.environment}"
  tags = merge(var.tags, { app = "iefms", environment = var.environment })
  # Storage account names: 3-24 lowercase letters and digits, globally unique.
  storage_name = substr(replace("${var.prefix}${var.environment}${random_string.suffix.result}", "-", ""), 0, 24)
}

data "azurerm_client_config" "current" {}

resource "random_string" "suffix" {
  length  = 5
  special = false
  upper   = false
}

resource "random_password" "postgres" {
  length  = 32
  special = false
}

resource "random_password" "jwt" {
  length  = 48
  special = false
}

resource "azurerm_resource_group" "main" {
  name     = "rg-${local.name}"
  location = var.location
  tags     = local.tags
}

# ---------- monitoring ----------
resource "azurerm_log_analytics_workspace" "main" {
  name                = "log-${local.name}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  sku                 = "PerGB2018"
  retention_in_days   = 30
  tags                = local.tags
}

resource "azurerm_application_insights" "main" {
  name                = "appi-${local.name}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  workspace_id        = azurerm_log_analytics_workspace.main.id
  application_type    = "Node.JS"
  tags                = local.tags
}

# ---------- network: the database has no public endpoint; only services inside this network reach it ----------
resource "azurerm_virtual_network" "main" {
  name                = "vnet-${local.name}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  address_space       = [var.vnet_cidr]
  tags                = local.tags
}

# Container Apps environment (workload profiles environment: a /27 or larger, delegated to Microsoft.App).
resource "azurerm_subnet" "apps" {
  name                 = "snet-apps"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = [cidrsubnet(var.vnet_cidr, 7, 0)] # /23 when the network is a /16
  delegation {
    name = "container-apps"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

# PostgreSQL Flexible Server is injected into its own delegated subnet.
resource "azurerm_subnet" "postgres" {
  name                 = "snet-postgres"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = [cidrsubnet(var.vnet_cidr, 8, 2)] # /24
  delegation {
    name = "postgres"
    service_delegation {
      name    = "Microsoft.DBforPostgreSQL/flexibleServers"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

# The Flex Consumption function app sends its outbound traffic through this subnet (virtual network integration).
resource "azurerm_subnet" "functions" {
  name                 = "snet-functions"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = [cidrsubnet(var.vnet_cidr, 10, 12)] # /26
  delegation {
    name = "functions"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

# Private DNS: the server's name resolves to its private address, inside the network only.
resource "azurerm_private_dns_zone" "postgres" {
  name                = "${local.name}.private.postgres.database.azure.com"
  resource_group_name = azurerm_resource_group.main.name
  tags                = local.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "postgres" {
  name                  = "link-${local.name}"
  private_dns_zone_name = azurerm_private_dns_zone.postgres.name
  resource_group_name   = azurerm_resource_group.main.name
  virtual_network_id    = azurerm_virtual_network.main.id
  tags                  = local.tags
}

# ---------- identity + secrets ----------
resource "azurerm_user_assigned_identity" "app" {
  name                = "id-${local.name}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  tags                = local.tags
}

resource "azurerm_key_vault" "main" {
  name                       = substr("kv-${local.name}-${random_string.suffix.result}", 0, 24)
  location                   = azurerm_resource_group.main.location
  resource_group_name        = azurerm_resource_group.main.name
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  purge_protection_enabled   = var.environment == "prod"
  soft_delete_retention_days = 7
  tags                       = local.tags
}

# Whoever runs Terraform may write secrets; the app identity may only read them.
resource "azurerm_role_assignment" "kv_deployer" {
  scope                = azurerm_key_vault.main.id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = data.azurerm_client_config.current.object_id
}

resource "azurerm_role_assignment" "kv_app" {
  scope                = azurerm_key_vault.main.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.app.principal_id
}

resource "azurerm_key_vault_secret" "database_url" {
  name         = "database-url"
  value        = "postgres://${var.postgres_admin}:${random_password.postgres.result}@${azurerm_postgresql_flexible_server.main.fqdn}:5432/iefms?sslmode=require"
  key_vault_id = azurerm_key_vault.main.id
  depends_on   = [azurerm_role_assignment.kv_deployer]
}

resource "azurerm_key_vault_secret" "storage" {
  name         = "storage-connection"
  value        = azurerm_storage_account.attachments.primary_connection_string
  key_vault_id = azurerm_key_vault.main.id
  depends_on   = [azurerm_role_assignment.kv_deployer]
}

resource "azurerm_key_vault_secret" "jwt" {
  name         = "dev-jwt-secret"
  value        = random_password.jwt.result
  key_vault_id = azurerm_key_vault.main.id
  depends_on   = [azurerm_role_assignment.kv_deployer]
}

# ---------- data ----------
resource "azurerm_postgresql_flexible_server" "main" {
  name                   = "psql-${local.name}-${random_string.suffix.result}"
  location               = azurerm_resource_group.main.location
  resource_group_name    = azurerm_resource_group.main.name
  version                = "16"
  sku_name               = var.postgres_sku
  storage_mb             = 32768
  backup_retention_days  = 7
  administrator_login    = var.postgres_admin
  administrator_password = random_password.postgres.result
  # Private access (virtual network integration): no public endpoint at all, so no firewall rules. The often-seen
  # "allow Azure services" rule (0.0.0.0) would let in traffic from ANY Azure customer's resources, not just ours.
  public_network_access_enabled = false
  delegated_subnet_id           = azurerm_subnet.postgres.id
  private_dns_zone_id           = azurerm_private_dns_zone.postgres.id
  zone                          = "1"
  tags                          = local.tags

  depends_on = [azurerm_private_dns_zone_virtual_network_link.postgres]
}

resource "azurerm_postgresql_flexible_server_database" "iefms" {
  name      = "iefms"
  server_id = azurerm_postgresql_flexible_server.main.id
  charset   = "UTF8"
  collation = "en_US.utf8"
}

resource "azurerm_storage_account" "attachments" {
  name                            = local.storage_name
  location                        = azurerm_resource_group.main.location
  resource_group_name             = azurerm_resource_group.main.name
  account_tier                    = "Standard"
  account_replication_type        = var.environment == "prod" ? "ZRS" : "LRS"
  min_tls_version                 = "TLS1_2"
  allow_nested_items_to_be_public = false
  tags                            = local.tags

  blob_properties {
    versioning_enabled = true
    delete_retention_policy {
      days = 14
    }
  }
}

resource "azurerm_storage_container" "attachments" {
  name                  = "coms-attachments"
  storage_account_id    = azurerm_storage_account.attachments.id
  container_access_type = "private"
}

# ---------- app: Container Apps ----------
resource "azurerm_container_app_environment" "main" {
  name                       = "cae-${local.name}"
  location                   = azurerm_resource_group.main.location
  resource_group_name        = azurerm_resource_group.main.name
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id
  infrastructure_subnet_id   = azurerm_subnet.apps.id # inside the network, so the apps reach the private database
  tags                       = local.tags

  # Workload profiles environment with the serverless "Consumption" profile (pay per use, scale to zero).
  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

resource "azurerm_container_app" "api" {
  name                         = "ca-${local.name}-api"
  container_app_environment_id = azurerm_container_app_environment.main.id
  resource_group_name          = azurerm_resource_group.main.name
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"
  tags                         = local.tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.app.id]
  }

  secret {
    name                = "database-url"
    key_vault_secret_id = azurerm_key_vault_secret.database_url.versionless_id
    identity            = azurerm_user_assigned_identity.app.id
  }
  secret {
    name                = "storage-connection"
    key_vault_secret_id = azurerm_key_vault_secret.storage.versionless_id
    identity            = azurerm_user_assigned_identity.app.id
  }

  ingress {
    external_enabled = false # only the web app (same environment) calls the API
    target_port      = 4100
    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  template {
    min_replicas = 1
    max_replicas = 5

    container {
      name   = "api"
      image  = "${var.image_registry}/iefms-api:${var.image_tag}"
      cpu    = 0.5
      memory = "1Gi"

      env {
        name  = "AUTH_MODE"
        value = "entra"
      }
      env {
        name  = "ENTRA_TENANT_ID"
        value = data.azurerm_client_config.current.tenant_id
      }
      env {
        name  = "ENTRA_API_AUDIENCE"
        value = var.entra_api_audience
      }
      env {
        name        = "DATABASE_URL"
        secret_name = "database-url"
      }
      env {
        name        = "AZURE_STORAGE_CONNECTION_STRING"
        secret_name = "storage-connection"
      }

      readiness_probe {
        transport = "HTTP"
        path      = "/health"
        port      = 4100
      }
      liveness_probe {
        transport = "HTTP"
        path      = "/health"
        port      = 4100
      }
    }

    http_scale_rule {
      name                = "http"
      concurrent_requests = "50"
    }
  }

  depends_on = [azurerm_role_assignment.kv_app]
}

resource "azurerm_container_app" "web" {
  name                         = "ca-${local.name}-web"
  container_app_environment_id = azurerm_container_app_environment.main.id
  resource_group_name          = azurerm_resource_group.main.name
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"
  tags                         = local.tags

  ingress {
    external_enabled = true
    target_port      = 80
    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  template {
    min_replicas = 1
    max_replicas = 3

    container {
      name   = "web"
      image  = "${var.image_registry}/iefms-web:${var.image_tag}"
      cpu    = 0.25
      memory = "0.5Gi"

      env {
        name  = "API_UPSTREAM"
        value = "https://${azurerm_container_app.api.ingress[0].fqdn}"
      }
      # Microsoft Entra ID sign-in in the browser (MSAL); written into /config.json by the container.
      env {
        name  = "WEB_AUTH_MODE"
        value = "entra"
      }
      env {
        name  = "ENTRA_CLIENT_ID"
        value = var.entra_web_client_id
      }
      env {
        name  = "ENTRA_TENANT_ID"
        value = data.azurerm_client_config.current.tenant_id
      }
      env {
        name  = "ENTRA_API_SCOPE"
        value = var.entra_api_scope
      }
    }
  }
}

resource "azurerm_container_app_job" "migrate" {
  name                         = "caj-${local.name}-migrate"
  location                     = azurerm_resource_group.main.location
  resource_group_name          = azurerm_resource_group.main.name
  container_app_environment_id = azurerm_container_app_environment.main.id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = 3600
  replica_retry_limit          = 0 # a failed validation must stop the cut-over and be looked at, not retried
  tags                         = local.tags

  manual_trigger_config {
    parallelism              = 1
    replica_completion_count = 1
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.app.id]
  }

  secret {
    name                = "database-url"
    key_vault_secret_id = azurerm_key_vault_secret.database_url.versionless_id
    identity            = azurerm_user_assigned_identity.app.id
  }
  secret {
    name                = "storage-connection"
    key_vault_secret_id = azurerm_key_vault_secret.storage.versionless_id
    identity            = azurerm_user_assigned_identity.app.id
  }

  template {
    container {
      name   = "migrate"
      image  = "${var.image_registry}/iefms-migrate:${var.image_tag}"
      cpu    = 1
      memory = "2Gi"
      env {
        name        = "DATABASE_URL"
        secret_name = "database-url"
      }
      env {
        name        = "AZURE_STORAGE_CONNECTION_STRING"
        secret_name = "storage-connection"
      }
    }
  }

  depends_on = [azurerm_role_assignment.kv_app]
}

# ---------- the rebuilt agent: Azure Functions ----------
resource "azurerm_storage_account" "functions" {
  name                     = substr("st${replace(local.name, "-", "")}fn${random_string.suffix.result}", 0, 24)
  location                 = azurerm_resource_group.main.location
  resource_group_name      = azurerm_resource_group.main.name
  account_tier             = "Standard"
  account_replication_type = "LRS"
  min_tls_version          = "TLS1_2"
  tags                     = local.tags
}

# The deployment package lives in a private blob container; the app reads it with its managed identity.
resource "azurerm_storage_container" "functions_package" {
  name                  = "app-package"
  storage_account_id    = azurerm_storage_account.functions.id
  container_access_type = "private"
}

resource "azurerm_role_assignment" "functions_storage" {
  scope                = azurerm_storage_account.functions.id
  role_definition_name = "Storage Blob Data Owner"
  principal_id         = azurerm_user_assigned_identity.app.principal_id
}

# Flex Consumption: pay per execution like the classic Consumption plan (which Microsoft retires for Linux on
# 30 September 2028), plus virtual network integration, which this app needs to reach the private database.
resource "azurerm_service_plan" "functions" {
  name                = "asp-${local.name}-fn"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  os_type             = "Linux"
  sku_name            = "FC1"
  tags                = local.tags
}

resource "azurerm_function_app_flex_consumption" "escalate" {
  name                              = "func-${local.name}-${random_string.suffix.result}"
  location                          = azurerm_resource_group.main.location
  resource_group_name               = azurerm_resource_group.main.name
  service_plan_id                   = azurerm_service_plan.functions.id
  storage_container_type            = "blobContainer"
  storage_container_endpoint        = "${azurerm_storage_account.functions.primary_blob_endpoint}${azurerm_storage_container.functions_package.name}"
  storage_authentication_type       = "UserAssignedIdentity"
  storage_user_assigned_identity_id = azurerm_user_assigned_identity.app.id
  runtime_name                      = "node"
  runtime_version                   = "22"
  instance_memory_in_mb             = 2048
  maximum_instance_count            = 40
  virtual_network_subnet_id         = azurerm_subnet.functions.id
  https_only                        = true
  tags                              = local.tags

  # The system-assigned identity resolves the Key Vault reference below (granted in functions_key_vault).
  identity {
    type         = "SystemAssigned, UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.app.id]
  }

  site_config {
    application_insights_connection_string = azurerm_application_insights.main.connection_string
  }

  app_settings = {
    # Key Vault reference: the platform resolves it with the managed identity; the secret never sits in app settings.
    # Timers on Linux plans run in UTC (WEBSITE_TIME_ZONE is not supported there): "0 30 0 * * *" = 06:00 IST.
    DATABASE_URL = "@Microsoft.KeyVault(SecretUri=${azurerm_key_vault_secret.database_url.versionless_id})"
  }

  depends_on = [azurerm_role_assignment.functions_storage]
}

# Created after the app (it needs the app's identity). The platform retries Key Vault references, so the first
# start may show the setting as unresolved for a few minutes.
resource "azurerm_role_assignment" "functions_key_vault" {
  scope                = azurerm_key_vault.main.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_function_app_flex_consumption.escalate.identity[0].principal_id
}
