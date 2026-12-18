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

variable "entra_api_audience" {
  description = "Application ID URI of the API's Entra ID app registration"
  type        = string
  default     = "api://iefms"
}

variable "tags" {
  description = "Extra tags for every resource"
  type        = map(string)
  default     = {}
}
