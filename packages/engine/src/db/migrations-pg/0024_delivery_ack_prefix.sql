-- min_compatible_generation: 24
CREATE INDEX "idx_deliveries_ack_prefix" ON "deliveries" USING btree ("workspace_id","agent_id","seq") WHERE "deliveries"."status" NOT IN ('acked', 'dead_lettered');