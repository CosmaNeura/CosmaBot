variable "subscription_id" {
  type        = string
  description = "Azure subscription for OS synth only."
  default     = "bab2a709-1fcb-4c87-a9fc-802f7477ec13"
}

variable "location" {
  type        = string
  description = "Azure region for RG and most resources."
  default     = "eastus"
}

variable "postgres_location" {
  type        = string
  description = "Region for PostgreSQL Flexible Server. Defaults to centralus because this sponsorship subscription restricts Flexible Server provisioning in eastus/eastus2 (empty Version set / ParameterOutOfRange)."
  default     = "centralus"
}

variable "postgres_zone" {
  type        = string
  description = "Existing PostgreSQL availability zone, pinned to prevent drift."
  default     = "1"
}

variable "resource_group_name" {
  type        = string
  description = "OS-named resource group (must not collide with Track A)."
  default     = "cosmaneura-os-synth"
}

variable "name_prefix" {
  type        = string
  description = "Short prefix for resource names (alphanumeric where required)."
  default     = "cosmasossynth"
}

variable "postgres_admin_login" {
  type        = string
  description = "Postgres admin login (non-secret)."
  default     = "cosmas_os_admin"
}

variable "postgres_admin_password" {
  type        = string
  description = "Postgres admin password. Supply only at apply via TF_VAR_postgres_admin_password. Never commit."
  sensitive   = true
}

variable "runtime_database_login" {
  type        = string
  description = "Non-admin PostgreSQL role used by the API and worker (non-secret). Prepare it before apply; see README."
  default     = "cosmas_os_runtime"

  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{2,62}$", var.runtime_database_login))
    error_message = "runtime_database_login must be a lowercase PostgreSQL role name."
  }
}

variable "runtime_database_password" {
  type        = string
  description = "Password for runtime_database_login. Supply only at apply via TF_VAR_runtime_database_password. Never commit."
  sensitive   = true

  validation {
    condition     = can(regex("^[!-~]{24,}$", var.runtime_database_password))
    error_message = "runtime_database_password must contain at least 24 printable ASCII characters."
  }
}

variable "api_image" {
  type        = string
  description = "Digest-pinned Cosmas OS image in the dedicated synth ACR."
  default     = "cosmasossynthacrrkpt0e.azurecr.io/cosmas-os@sha256:af48b5b22b15d64f5592405a7ac041237224fb7a1ed05b8041e0b60f5a5ca6be"

  validation {
    condition     = can(regex("^cosmasossynthacrrkpt0e\\.azurecr\\.io/cosmas-os@sha256:[0-9a-f]{64}$", var.api_image))
    error_message = "api_image must be the digest-pinned cosmas-os image in the dedicated synth ACR."
  }
}

variable "worker_image" {
  type        = string
  description = "Digest-pinned Cosmas OS image in the dedicated synth ACR."
  default     = "cosmasossynthacrrkpt0e.azurecr.io/cosmas-os@sha256:af48b5b22b15d64f5592405a7ac041237224fb7a1ed05b8041e0b60f5a5ca6be"

  validation {
    condition     = can(regex("^cosmasossynthacrrkpt0e\\.azurecr\\.io/cosmas-os@sha256:[0-9a-f]{64}$", var.worker_image))
    error_message = "worker_image must be the digest-pinned cosmas-os image in the dedicated synth ACR."
  }
}

variable "redis_sku_name" {
  type        = string
  description = "Azure Cache for Redis SKU name."
  default     = "Basic"
}

variable "redis_family" {
  type        = string
  description = "Azure Cache for Redis family."
  default     = "C"
}

variable "redis_capacity" {
  type        = number
  description = "Azure Cache for Redis capacity."
  default     = 0
}

variable "postgres_sku_name" {
  type        = string
  description = "Postgres Flexible Server SKU."
  default     = "B_Standard_B1ms"
}

variable "enable_public_postgres" {
  type        = bool
  description = "Allow public network access on Postgres for tiny synth (tighten before D3)."
  default     = true
}
