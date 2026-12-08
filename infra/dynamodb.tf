# The six tables behind src/aws/dynamo-store.ts. Keys and indexes must match that file and the
# test copy in tests/dynamo-local.ts.
#
# PROVISIONED mode with small fixed capacity: covered by the always-free tier
# (25 read + 25 write units for the whole account). 6 tables + 1 index at 2 units = 14 of each.
# Only key attributes are declared here; DynamoDB does not need the other fields in advance.

# One item per user: email, disabled flag, limit overrides, and checkCount (for the check limit).
resource "aws_dynamodb_table" "users" {
  name           = "${local.name}-users"
  billing_mode   = "PROVISIONED"
  read_capacity  = var.table_read_capacity
  write_capacity = var.table_write_capacity
  hash_key       = "userId"

  attribute {
    name = "userId"
    type = "S"
  }
}

# One item per check. Partition key userId keeps each user's checks together (tenant isolation:
# every read names the user). The "due-index" lets the dispatcher (Phase 4) find due checks
# without reading the whole table: every check has dueKey = "due", sorted by nextRunAt.
resource "aws_dynamodb_table" "checks" {
  name           = "${local.name}-checks"
  billing_mode   = "PROVISIONED"
  read_capacity  = var.table_read_capacity
  write_capacity = var.table_write_capacity
  hash_key       = "userId"
  range_key      = "id"

  attribute {
    name = "userId"
    type = "S"
  }
  attribute {
    name = "id"
    type = "S"
  }
  attribute {
    name = "dueKey"
    type = "S"
  }
  attribute {
    name = "nextRunAt"
    type = "S"
  }

  global_secondary_index {
    name            = "due-index"
    projection_type = "ALL"
    key_schema {
      attribute_name = "dueKey"
      key_type       = "HASH"
    }
    key_schema {
      attribute_name = "nextRunAt"
      key_type       = "RANGE"
    }
    read_capacity  = var.table_read_capacity
    write_capacity = var.table_write_capacity
  }
}

# One item per check run. pk = "userId#checkId", sort key = slot, so a retried job for the same
# slot lands on the same item. The "by-time" index sorts the same items by timestamp for the
# results list and stats. A LOCAL index must be created together with the table, and shares its capacity.
resource "aws_dynamodb_table" "results" {
  name           = "${local.name}-results"
  billing_mode   = "PROVISIONED"
  read_capacity  = var.table_read_capacity
  write_capacity = var.table_write_capacity
  hash_key       = "pk"
  range_key      = "slot"

  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "slot"
    type = "S"
  }
  attribute {
    name = "timestamp"
    type = "S"
  }

  local_secondary_index {
    name            = "by-time"
    range_key       = "timestamp"
    projection_type = "ALL"
  }

  # DynamoDB deletes an item some time after its expiresAt (Unix seconds) has passed. Free.
  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }
}

# Monthly counters per user: checks added, runs, alerts.
resource "aws_dynamodb_table" "usage" {
  name           = "${local.name}-usage"
  billing_mode   = "PROVISIONED"
  read_capacity  = var.table_read_capacity
  write_capacity = var.table_write_capacity
  hash_key       = "userId"
  range_key      = "month"

  attribute {
    name = "userId"
    type = "S"
  }
  attribute {
    name = "month"
    type = "S"
  }
}

# "Check X was queued for slot 10:05": stops the dispatcher queueing a check twice (Phase 4).
resource "aws_dynamodb_table" "slots" {
  name           = "${local.name}-slots"
  billing_mode   = "PROVISIONED"
  read_capacity  = var.table_read_capacity
  write_capacity = var.table_write_capacity
  hash_key       = "checkId"
  range_key      = "slot"

  attribute {
    name = "checkId"
    type = "S"
  }
  attribute {
    name = "slot"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }
}

# "The dispatcher last ran at ...", shown on the admin health page.
resource "aws_dynamodb_table" "heartbeats" {
  name           = "${local.name}-heartbeats"
  billing_mode   = "PROVISIONED"
  read_capacity  = var.table_read_capacity
  write_capacity = var.table_write_capacity
  hash_key       = "name"

  attribute {
    name = "name"
    type = "S"
  }
}
