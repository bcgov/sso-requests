resource "time_static" "bucket_deployment" {}

locals {
  bucket_name = var.bucket_name_prefix
}

resource "aws_s3_bucket" "client_contacts" {
  bucket = local.bucket_name
}

resource "aws_s3_bucket_public_access_block" "client_contacts" {
  bucket = aws_s3_bucket.client_contacts.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "client_contacts" {
  bucket = aws_s3_bucket.client_contacts.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "client_contacts" {
  bucket = aws_s3_bucket.client_contacts.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "client_contacts" {
  bucket = aws_s3_bucket.client_contacts.id

  rule {
    id     = "expire-contact-exports"
    status = "Enabled"

    filter {
      prefix = var.object_prefix
    }

    expiration {
      days = var.retention_days
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}
