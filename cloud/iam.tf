data "aws_iam_policy_document" "lambda_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "client_contact_export" {
  name_prefix        = "sso-client-contact-export-"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

data "aws_iam_policy_document" "client_contact_export" {
  statement {
    sid       = "WriteLambdaLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.client_contact_export.arn}:*"]
  }

  statement {
    sid       = "ListContactExports"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.client_contacts.arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = [var.object_prefix, "${var.object_prefix}*"]
    }
  }

  statement {
    sid       = "ManageContactExports"
    actions   = ["s3:DeleteObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.client_contacts.arn}/${var.object_prefix}*"]
  }
}

resource "aws_iam_role_policy" "client_contact_export" {
  name_prefix = "sso-client-contact-export-"
  role        = aws_iam_role.client_contact_export.id
  policy      = data.aws_iam_policy_document.client_contact_export.json
}
