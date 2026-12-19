import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261219003652_route_attempt_pricing_evidence",
  statements: [`ALTER TABLE \`route_attempt\` ADD \`pricing_evidence\` text;`],
}

export default migration
