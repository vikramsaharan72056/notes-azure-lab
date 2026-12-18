variable "prefix" {
  description = "Short name used in every resource name"
  type        = string
  default     = "iefms"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,10}$", var.prefix))
    error_message = "Lowercase letters, digits and dashes, 2-11 characters."
  }
}

variable "environment" {
  description = "dev, test or prod"
  type        = string
  default     = "dev"
  validation {
    condition     = contains(["dev", "test", "prod"], var.environment)
    error_message = "environment must be dev, test or prod."
  }
}

variable "location" {
  description = "Azure region"
  type        = string
  default     = "centralindia"
}

variable "postgres_admin" {
  description = "PostgreSQL administrator login (the password is generated and kept in Key Vault)"
  type        = string
  default     = "iefmsadmin"
}

variable "postgres_sku" {
  description = "Flexible Server SKU; burstable for dev, general purpose for prod"
  type        = string
  default     = "B_Standard_B1ms"
}

variable "image_registry" {
  description = "Where CI pushes the images"
  type        = string
  default     = "ghcr.io/vikramsaharan72056"
}

variable "image_tag" {
  description = "Image tag to deploy (CI uses the git commit SHA)"
  type        = string
  default     = "latest"
}

# Microsoft Entra ID app registrations, created once by a tenant administrator:
#   - "IEFMS API": exposes the scope access_as_user and the app role Admin; manifest accessTokenAcceptedVersion = 2
#   - "IEFMS web": a single-page application (SPA) with redirect URI https://<web_url>/, allowed to call that scope
variable "entra_api_audience" {
  description = "Application (client) ID of the IEFMS API app registration. v2.0 access tokens carry it as their audience (aud)."
  type        = string
  validation {
    condition     = can(regex("^[0-9a-fA-F-]{36}$", var.entra_api_audience))
    error_message = "Use the API app registration's Application (client) ID, a GUID (not the api:// URI)."
  }
}

variable "entra_api_scope" {
  description = "Scope the web app asks for, e.g. api://<api-client-id>/access_as_user"
  type        = string
}

variable "entra_web_client_id" {
  description = "Application (client) ID of the IEFMS web (single-page app) registration"
  type        = string
}

variable "vnet_cidr" {
  description = "Address space of the virtual network (a /16; subnets are carved out of it)"
  type        = string
  default     = "10.40.0.0/16"
}

variable "tags" {
  description = "Extra tags for every resource"
  type        = map(string)
  default     = {}
}
