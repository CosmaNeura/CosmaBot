# Generated at apply time; never supplied by an owner paste or by an agent.
# The password secret is available for prepare_beta_database before the gated
# database-url secret is published to API/worker revisions.
resource "random_password" "runtime_database" {
  length           = 32
  special          = true
  override_special = "!#$%&*()-_=+[]{}<>:?"
  min_lower        = 1
  min_upper        = 1
  min_numeric      = 1
  min_special      = 1
}

locals {
  database_url = format(
    "postgresql+psycopg://%s:%s@%s:5432/cosmas_os?sslmode=require",
    replace(urlencode(var.runtime_database_login), "+", "%20"),
    replace(urlencode(random_password.runtime_database.result), "+", "%20"),
    azurerm_postgresql_flexible_server.synth.fqdn,
  )
  redis_url = format(
    "rediss://:%s@%s:%d/0?ssl_cert_reqs=required",
    replace(urlencode(azurerm_redis_cache.synth.primary_access_key), "+", "%20"),
    azurerm_redis_cache.synth.hostname,
    azurerm_redis_cache.synth.ssl_port,
  )
}

# Documents the expected non-admin runtime role and least-privilege grants.
# Azure Flexible Server has no azurerm resource for CREATE ROLE; the role is
# created by prepare_beta_database. This resource refuses to complete until
# that preparation is attested via runtime_database_role_prepared.
resource "terraform_data" "runtime_database_role" {
  input = {
    login                 = var.runtime_database_login
    admin_login           = var.postgres_admin_login
    privileges            = "CONNECT,USAGE,SELECT,INSERT,UPDATE,DELETE on application tables; no CREATE/DDL; no audit rewrite"
    schema_create_revoked = true
    prepared_by           = "prepare_beta_database"
  }

  lifecycle {
    precondition {
      condition     = var.runtime_database_role_prepared
      error_message = "Set runtime_database_role_prepared=true only after prepare_beta_database created the runtime role with least-privilege grants; refuse to publish database-url until then."
    }
    precondition {
      condition     = lower(var.runtime_database_login) != lower(var.postgres_admin_login)
      error_message = "runtime_database_login must not be the PostgreSQL server administrator."
    }
  }
}

# Ungated: available so an operator can prepare the role before apps switch.
resource "azurerm_key_vault_secret" "runtime_database_password" {
  name         = "runtime-database-password"
  value        = random_password.runtime_database.result
  key_vault_id = azurerm_key_vault.synth.id
  content_type = "Cosmas OS synth runtime database password (not used by apps)"
  tags         = local.tags

  depends_on = [azurerm_role_assignment.kv_secrets_officer_deployer]
}

resource "azurerm_key_vault_secret" "database_url" {
  name         = "database-url"
  value        = local.database_url
  key_vault_id = azurerm_key_vault.synth.id
  content_type = "Cosmas OS synth DATABASE_URL"
  tags         = local.tags

  depends_on = [
    azurerm_role_assignment.kv_secrets_officer_deployer,
    terraform_data.runtime_database_role,
  ]

  lifecycle {
    precondition {
      condition     = var.runtime_database_role_prepared
      error_message = "runtime_database_role_prepared must be true after the runtime role exists with least-privilege grants; refuse to point apps at a missing role."
    }
    precondition {
      condition     = lower(var.runtime_database_login) != lower(var.postgres_admin_login)
      error_message = "runtime_database_login must not be the PostgreSQL server administrator."
    }
    precondition {
      condition     = random_password.runtime_database.result != var.postgres_admin_password
      error_message = "runtime database password must differ from the administrator password."
    }
  }
}

resource "azurerm_key_vault_secret" "redis_url" {
  name         = "redis-url"
  value        = local.redis_url
  key_vault_id = azurerm_key_vault.synth.id
  content_type = "Cosmas OS synth REDIS_URL"
  tags         = local.tags

  depends_on = [azurerm_role_assignment.kv_secrets_officer_deployer]
}
