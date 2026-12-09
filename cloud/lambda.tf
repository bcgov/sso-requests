resource "aws_cloudwatch_log_group" "client_contact_export" {
  name              = "/aws/lambda/sso-client-contact-export"
  retention_in_days = 30
}

data "archive_file" "client_contact_export" {
  type        = "zip"
  source_dir  = "${path.module}/lambda"
  output_path = "${path.module}/lambda.zip"
  excludes    = ["*.test.mjs"]
}

resource "aws_lambda_function" "client_contact_export" {
  function_name    = "sso-client-contact-export"
  description      = "Exports the CSS client contact list to S3 every morning."
  role             = aws_iam_role.client_contact_export.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  filename         = data.archive_file.client_contact_export.output_path
  source_code_hash = data.archive_file.client_contact_export.output_base64sha256

  memory_size = 256
  timeout     = 60

  environment {
    variables = {
      APP_URL              = var.app_url
      API_AUTH_SECRET      = var.api_auth_secret
      RC_SSO_OPS_WEBHOOK   = var.rc_sso_ops_webhook
      S3_BUCKET            = aws_s3_bucket.client_contacts.id
      OBJECT_PREFIX        = var.object_prefix
      RETENTION_FILE_COUNT = tostring(var.retention_file_count)
      RETENTION_DAYS       = tostring(var.retention_days)
    }
  }

  depends_on = [
    aws_cloudwatch_log_group.client_contact_export,
    aws_iam_role_policy.client_contact_export,
  ]
}
