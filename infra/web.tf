# Phase 5: the web pages. A PRIVATE S3 bucket holds the files; CloudFront serves them to the world
# over HTTPS. Only CloudFront may read the bucket (Origin Access Control); the public cannot.
#
# Terraform creates the bucket, CloudFront and /config.json. The built site itself (web/dist) is
# uploaded by scripts/deploy-web.ps1, so a code change never needs `terraform apply`.

# ---------- the bucket ----------

resource "aws_s3_bucket" "web" {
  # Bucket names are global across all AWS accounts; the account id makes ours unique.
  bucket = "${local.name}-web-${data.aws_caller_identity.current.account_id}"

  # Course project: `terraform destroy` may delete the uploaded files too.
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "web" {
  bucket                  = aws_s3_bucket.web.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# Object ownership "bucket owner enforced" = ACLs are switched off; only policies decide access.
resource "aws_s3_bucket_ownership_controls" "web" {
  bucket = aws_s3_bucket.web.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# Encryption at rest with S3-managed keys (free). Versioning stays off: the site can always be
# rebuilt from git, and old versions would only cost storage.
resource "aws_s3_bucket_server_side_encryption_configuration" "web" {
  bucket = aws_s3_bucket.web.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# Only OUR CloudFront distribution may read files (GetObject only; it cannot list or write).
resource "aws_s3_bucket_policy" "web" {
  bucket = aws_s3_bucket.web.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowCloudFrontRead"
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.web.arn}/*" # every file in THIS bucket
      Condition = {
        StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.web.arn }
      }
    }]
  })

  depends_on = [aws_s3_bucket_public_access_block.web]
}

# The site's settings. All four values are public by design (the browser needs them).
resource "aws_s3_object" "web_config" {
  bucket        = aws_s3_bucket.web.id
  key           = "config.json"
  content_type  = "application/json"
  cache_control = "no-cache" # browsers and CloudFront ask again every time
  content = jsonencode({
    api_url       = aws_apigatewayv2_api.http.api_endpoint
    user_pool_id  = aws_cognito_user_pool.main.id
    app_client_id = aws_cognito_user_pool_client.web.id
    aws_region    = var.aws_region
  })
}

# ---------- CloudFront ----------

# How CloudFront proves to S3 who it is (signed requests). Replaces the older "OAI".
resource "aws_cloudfront_origin_access_control" "web" {
  name                              = "${local.name}-web"
  description                       = "CloudFront reads the private web bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# AWS's ready-made cache policy: caches according to the files' Cache-Control headers
# (set by deploy-web.ps1: hashed assets for a year, index.html and config.json never),
# ignores cookies and query strings, and allows gzip/brotli compression.
data "aws_cloudfront_cache_policy" "caching_optimized" {
  name = "Managed-CachingOptimized"
}

locals {
  # SAME policy as web/vite.config.ts (tests/web-csp.spec.ts checks that they match).
  # connect-src: the browser may only call this region's API Gateway and Cognito.
  # The API is a wildcard because the exact address would create a cycle: the API's CORS setting
  # needs this distribution's address, so this distribution cannot also need the API's address.
  web_content_security_policy = join("; ", [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    "connect-src 'self' https://*.execute-api.${var.aws_region}.amazonaws.com https://cognito-idp.${var.aws_region}.amazonaws.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ])
}

# Security headers added to every response CloudFront sends.
resource "aws_cloudfront_response_headers_policy" "web" {
  name    = "${local.name}-web-security"
  comment = "CSP, HSTS, nosniff, no framing, no referrer"

  security_headers_config {
    content_security_policy {
      content_security_policy = local.web_content_security_policy
      override                = true
    }
    content_type_options {
      override = true # X-Content-Type-Options: nosniff
    }
    frame_options {
      frame_option = "DENY" # nobody may show the site inside a frame (clickjacking)
      override     = true
    }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
    strict_transport_security {
      access_control_max_age_sec = 31536000 # browsers use HTTPS only for this site for a year
      include_subdomains         = true
      override                   = true
    }
  }
}

resource "aws_cloudfront_distribution" "web" {
  enabled             = true
  comment             = "${local.name} web pages"
  default_root_object = "index.html"
  is_ipv6_enabled     = true
  http_version        = "http2and3"
  price_class         = var.web_price_class
  # No custom error pages: the app uses #/hash routes, so CloudFront only ever serves real files.

  origin {
    origin_id                = "web-bucket"
    domain_name              = aws_s3_bucket.web.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.web.id
  }

  default_cache_behavior {
    target_origin_id           = "web-bucket"
    viewer_protocol_policy     = "redirect-to-https" # http:// gets a redirect, never content
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.caching_optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.web.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  # The free *.cloudfront.net certificate. A custom domain would need ACM + Route 53 (not free).
  viewer_certificate {
    cloudfront_default_certificate = true
  }
}
