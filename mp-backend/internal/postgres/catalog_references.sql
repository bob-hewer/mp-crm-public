CREATE TABLE mpcrm_metadata.property_references (
 factory boolean NOT NULL, section text NOT NULL, entity_id uuid NOT NULL, path text[] NOT NULL,
 position integer NOT NULL CHECK(position >= 0),
 field_id uuid NOT NULL REFERENCES mpcrm_metadata.entities,
 attribute_id uuid REFERENCES mpcrm_metadata.entities,
 PRIMARY KEY(factory,section,entity_id,path,position),
 FOREIGN KEY(factory,section,entity_id,path) REFERENCES mpcrm_metadata.properties ON DELETE CASCADE
);
CREATE INDEX ON mpcrm_metadata.property_references (field_id);
CREATE INDEX ON mpcrm_metadata.property_references (attribute_id) WHERE attribute_id IS NOT NULL;
-- Bind the typed graph to its revision independently of the authored
-- values. A dropped edge or a role retargeted to another valid UUID must
-- fail verification even if the textual keys still compile.
CREATE OR REPLACE VIEW mpcrm_metadata.binding_receipt AS
SELECT sha256(convert_to(string_agg(binding, E'\n' ORDER BY binding COLLATE "C"), 'UTF8')) AS fingerprint
FROM (
 SELECT 'entity:' || row_to_json(e)::text AS binding FROM mpcrm_metadata.entities e
 UNION ALL SELECT 'relation:' || row_to_json(r)::text FROM mpcrm_metadata.relations r
 UNION ALL SELECT 'reference:' || row_to_json(p)::text FROM mpcrm_metadata.property_references p
 UNION ALL SELECT 'index:' || row_to_json(i)::text FROM mpcrm_metadata.index_members i
 UNION ALL SELECT 'definition:' || row_to_json(d)::text FROM mpcrm_metadata.definitions d
 UNION ALL SELECT 'grant:' || row_to_json(g)::text FROM (
   SELECT factory,section,entity_id,path,field_id,role_id,attribute_id,resource_id,action,scope,access_level
   FROM mpcrm_metadata.properties
   WHERE num_nonnulls(field_id,role_id,attribute_id,resource_id,action,scope,access_level)>0
 ) g
) AS graph;
