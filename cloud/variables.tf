variable "aws_region" {
  description = "AWS region for all resources."
  type        = string
  default     = "ca-central-1"
}

variable "app_url" {
  description = "Base URL of the CSS application."
  type        = string
  default     = "https://sso-requests.apps.gold.devops.gov.bc.ca"

  validation {
    condition     = can(regex("^https://", var.app_url))
    error_message = "app_url must use HTTPS."
  }
}

variable "api_auth_secret" {
  description = "Secret sent to /api/client-contact-list in the Authorization header."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.api_auth_secret) > 0
    error_message = "api_auth_secret cannot be empty."
  }
}

variable "rc_sso_ops_webhook" {
  description = "Rocket.Chat webhook used to notify the SSO team when API retrieval fails."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^https://", var.rc_sso_ops_webhook))
    error_message = "rc_sso_ops_webhook must be an HTTPS URL."
  }
}

variable "bucket_name_prefix" {
  description = "Prefix for the S3 bucket name. Terraform appends a stable UTC deployment timestamp."
  type        = string
  default     = "bcgov-sso-client-contacts"

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]{1,44}[a-z0-9]$", var.bucket_name_prefix))
    error_message = "bucket_name_prefix must use valid lowercase S3 bucket characters and leave room for the timestamp."
  }
}

variable "object_prefix" {
  description = "S3 key prefix for generated contact files."
  type        = string
  default     = "client-contacts/"
}

variable "retention_file_count" {
  description = "Maximum number of generated contact files to retain."
  type        = number
  default     = 7

  validation {
    condition     = var.retention_file_count >= 1
    error_message = "retention_file_count must be at least one."
  }
}

variable "retention_days" {
  description = "Maximum age in days for generated contact files."
  type        = number
  default     = 7

  validation {
    condition     = var.retention_days >= 1
    error_message = "retention_days must be at least one."
  }
}

variable "tags" {
  description = "Tags applied to all supported AWS resources."
  type        = map(string)
  default = {
    ManagedBy = "Terraform"
    Project   = "sso-requests"
    Component = "client-contact-export"
  }
}
