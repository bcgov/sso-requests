output "lambda_function_name" {
  description = "Name of the contact export Lambda function."
  value       = aws_lambda_function.client_contact_export.function_name
}

output "s3_bucket_name" {
  description = "Name of the S3 bucket containing contact export files."
  value       = aws_s3_bucket.client_contacts.id
}

output "eventbridge_rule_name" {
  description = "Name of the daily EventBridge rule."
  value       = aws_cloudwatch_event_rule.client_contact_export.name
}
