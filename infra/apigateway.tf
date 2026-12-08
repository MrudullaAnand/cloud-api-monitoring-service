# API Gateway "HTTP API": the public HTTPS address. It checks the Cognito token on every route,
# then hands the request to the API Lambda.

resource "aws_apigatewayv2_api" "http" {
  name          = "${local.name}-api"
  protocol_type = "HTTP"

  # Browsers ask "may this web site call you?" (CORS) before the real request. API Gateway answers
  # those questions itself, without calling the Lambda and without a token.
  cors_configuration {
    allow_origins  = local.cors_origins
    allow_methods  = ["GET", "POST", "PATCH", "DELETE", "OPTIONS"]
    allow_headers  = ["authorization", "content-type"]
    expose_headers = ["x-request-id"]
    max_age        = 3600
  }
}

locals {
  # Phase 5: the CloudFront site, plus the Vite dev server only if allow_localhost_cors = true,
  # plus any extra origins from cors_allowed_origins. Exact addresses only, no wildcards.
  cors_origins = distinct(concat(
    ["https://${aws_cloudfront_distribution.web.domain_name}"],
    var.allow_localhost_cors ? ["http://localhost:5173"] : [],
    var.cors_allowed_origins,
  ))
}

# Checks the token's signature (against Cognito's public keys), expiry, issuer and audience.
# A bad or missing token gets 401 here; the Lambda never runs (and costs nothing).
resource "aws_apigatewayv2_authorizer" "cognito" {
  api_id           = aws_apigatewayv2_api.http.id
  name             = "cognito-jwt"
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]

  jwt_configuration {
    issuer   = "https://${aws_cognito_user_pool.main.endpoint}"
    audience = [aws_cognito_user_pool_client.web.id] # only tokens made for OUR app client
  }
}

resource "aws_apigatewayv2_integration" "api" {
  api_id                 = aws_apigatewayv2_api.http.id
  integration_type       = "AWS_PROXY" # pass the whole request to the Lambda as an event
  integration_uri        = aws_lambda_function.api.invoke_arn
  payload_format_version = "2.0"
}

locals {
  # The 13 Phase 2 routes (src/api/app.ts). Anything else gets API Gateway's own 404.
  api_routes = toset([
    "GET /templates",
    "GET /me/usage",
    "POST /checks",
    "GET /checks",
    "GET /checks/{id}",
    "PATCH /checks/{id}",
    "DELETE /checks/{id}",
    "GET /checks/{id}/results",
    "GET /checks/{id}/stats",
    "GET /admin/users",
    "PATCH /admin/users/{id}",
    "GET /admin/health",
    "GET /admin/usage",
  ])
}

resource "aws_apigatewayv2_route" "api" {
  for_each = local.api_routes

  api_id             = aws_apigatewayv2_api.http.id
  route_key          = each.value
  target             = "integrations/${aws_apigatewayv2_integration.api.id}"
  authorization_type = "JWT"
  authorizer_id      = aws_apigatewayv2_authorizer.cognito.id
}

# "$default" stage: the API is served at the root of its URL (no /prod prefix) and every
# change is live straight away.
resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.http.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_rate_limit  = var.api_throttle_rate
    throttling_burst_limit = var.api_throttle_burst
  }
}

# Allows API Gateway (this API only) to call the Lambda.
resource "aws_lambda_permission" "api_gateway" {
  statement_id  = "AllowApiGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.http.execution_arn}/*/*" # any stage and route of THIS api
}
