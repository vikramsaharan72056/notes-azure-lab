output "web_url" {
  description = "Public URL of the IEFMS web app"
  value       = "https://${azurerm_container_app.web.ingress[0].fqdn}"
}

output "api_internal_fqdn" {
  value = azurerm_container_app.api.ingress[0].fqdn
}

output "postgres_fqdn" {
  description = "Resolves to a private address, and only inside the virtual network"
  value       = azurerm_postgresql_flexible_server.main.fqdn
}

output "function_app_name" {
  value = azurerm_function_app_flex_consumption.escalate.name
}

output "migrate_job_name" {
  description = "Run the migration: az containerapp job start -n <this> -g <resource group>"
  value       = azurerm_container_app_job.migrate.name
}

output "key_vault_name" {
  value = azurerm_key_vault.main.name
}

output "resource_group" {
  value = azurerm_resource_group.main.name
}
