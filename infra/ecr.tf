# ECR = AWS's private Docker registry. The runner's container image is pushed here
# (scripts/build-and-push-runner.ps1) and the runner Lambda is created from it.
#
# Chicken and egg: the repository must exist BEFORE an image can be pushed, and the Lambda needs
# the image. So the first deploy has 3 steps (docs/phase-4-code-guide.md, section 6):
#   1. terraform apply -target=aws_ecr_repository.runner ...   (repository only)
#   2. scripts/build-and-push-runner.ps1                       (image)
#   3. terraform apply with runner_image_uri set               (everything)

resource "aws_ecr_repository" "runner" {
  name                 = "${local.name}-runner"
  image_tag_mutability = "IMMUTABLE" # a tag always means the same image; the push script makes new tags
  force_delete         = true        # course project: terraform destroy may delete it with its images

  image_scanning_configuration {
    scan_on_push = true # basic vulnerability scan, no extra charge
  }
}

# Storage costs money per GB-month, so keep only the newest 3 images.
resource "aws_ecr_lifecycle_policy" "runner" {
  repository = aws_ecr_repository.runner.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep only the last 3 images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 3
      }
      action = { type = "expire" }
    }]
  })
}

data "aws_caller_identity" "current" {}

# Lets the Lambda service pull the image, but only for OUR runner function.
resource "aws_ecr_repository_policy" "runner" {
  repository = aws_ecr_repository.runner.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "LambdaPullForRunner"
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
      Condition = {
        StringEquals = {
          "aws:sourceArn" = "arn:aws:lambda:${var.aws_region}:${data.aws_caller_identity.current.account_id}:function:${local.name}-runner"
        }
      }
    }]
  })
}
