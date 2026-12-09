resource "aws_cloudwatch_event_rule" "client_contact_export" {
  name                = "sso-client-contact-export-daily"
  description         = "Exports client contacts every day at 03:00 UTC."
  schedule_expression = "cron(0 3 * * ? *)"
}

resource "aws_cloudwatch_event_target" "client_contact_export" {
  rule = aws_cloudwatch_event_rule.client_contact_export.name
  arn  = aws_lambda_function.client_contact_export.arn
}

resource "aws_lambda_permission" "eventbridge_client_contact_export" {
  statement_id  = "AllowEventBridgeClientContactExport"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.client_contact_export.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.client_contact_export.arn
}
