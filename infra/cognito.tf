# Login. Cognito stores the users and passwords and hands out signed tokens (JWTs).
# API Gateway checks those tokens; our code only reads the claims inside them.

resource "aws_cognito_user_pool" "main" {
  name = "${local.name}-users"

  # Lite tier: everything we need (email + password, groups). Free for the first 10,000
  # monthly active users, and the cheapest tier after that.
  user_pool_tier = "LITE"

  username_attributes      = ["email"] # people sign in with their email address
  auto_verified_attributes = ["email"]

  admin_create_user_config {
    allow_admin_create_user_only = !var.allow_self_signup
  }

  password_policy {
    minimum_length                   = 12
    require_lowercase                = true
    require_uppercase                = true
    require_numbers                  = true
    require_symbols                  = false
    temporary_password_validity_days = 7
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  # Course project: allow `terraform destroy` to remove the pool. Turn on for real users.
  deletion_protection = "INACTIVE"
}

# The "app client" is how a front end (browser page, script) talks to the pool.
# No client secret: a secret cannot be kept secret inside a browser, so public clients have none.
resource "aws_cognito_user_pool_client" "web" {
  name         = "${local.name}-web"
  user_pool_id = aws_cognito_user_pool.main.id

  generate_secret = false
  explicit_auth_flows = concat(
    ["ALLOW_USER_SRP_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"], # SRP: the password itself never leaves the browser
    var.allow_password_auth ? ["ALLOW_USER_PASSWORD_AUTH"] : [],
  )
  prevent_user_existence_errors = "ENABLED" # "wrong email or password", never "no such user"
  enable_token_revocation       = true

  id_token_validity      = 60
  access_token_validity  = 60
  refresh_token_validity = 30
  token_validity_units {
    id_token      = "minutes"
    access_token  = "minutes"
    refresh_token = "days"
  }
}

# Groups end up in the token as the "cognito:groups" claim, which the API turns into roles.
resource "aws_cognito_user_group" "user" {
  user_pool_id = aws_cognito_user_pool.main.id
  name         = "user"
  description  = "Can manage their own checks"
  precedence   = 10
}

resource "aws_cognito_user_group" "admin" {
  user_pool_id = aws_cognito_user_pool.main.id
  name         = "admin"
  description  = "Can manage accounts and see system-wide counts"
  precedence   = 1
}
