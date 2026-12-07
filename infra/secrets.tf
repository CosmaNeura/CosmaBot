# Generated at apply time; never supplied by an owner paste or by an agent.
# Stored only inside the composed Key Vault database-url secret.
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

resource "azurerm_key_vault_secret" "database_url" {
  name         = "database-url"
  value        = local.database_url
  key_vault_id = azurerm_key_vault.synth.id
  content_type = "Cosmas OS synth DATABASE_URL"
  tags         = local.tags

  depends_on = [azurerm_role_assignment.kv_secrets_officer_deployer]

  lifecycle {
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
