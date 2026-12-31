CREATE SCHEMA IF NOT EXISTS mpcrm_metadata;
CREATE TABLE mpcrm_metadata.catalog_revision (
 singleton boolean PRIMARY KEY CHECK(singleton),
 digest text NOT NULL,
 generation uuid NOT NULL,
 factory_hash text NOT NULL,
 custom_hash text NOT NULL,
 compiled_hash text NOT NULL,
 binding_hash bytea NOT NULL
);
CREATE TABLE mpcrm_metadata.legacy_sources (
 name text PRIMARY KEY, checksum text NOT NULL
);
CREATE TABLE mpcrm_metadata.entities (
 id uuid PRIMARY KEY,
 kind text NOT NULL CHECK(kind IN ('object','field','type','attribute','catalog','option','role','admin','files','messages')),
 owner_id uuid REFERENCES mpcrm_metadata.entities DEFERRABLE INITIALLY DEFERRED,
 key text NOT NULL,
 type_id uuid REFERENCES mpcrm_metadata.entities DEFERRABLE INITIALLY DEFERRED,
 catalog_id uuid REFERENCES mpcrm_metadata.entities DEFERRABLE INITIALLY DEFERRED,
 physical_name text,
 value_kind text,
 storage text,
 CHECK((kind IN ('field','attribute','option')) = (owner_id IS NOT NULL)),
 CHECK((kind='field') = (type_id IS NOT NULL)),
 UNIQUE NULLS NOT DISTINCT(kind,owner_id,key)
);
CREATE TABLE mpcrm_metadata.relations (
 field_id uuid NOT NULL REFERENCES mpcrm_metadata.entities,
 position integer NOT NULL CHECK(position>=0),
 target_id uuid NOT NULL REFERENCES mpcrm_metadata.entities,
 inverse_id uuid REFERENCES mpcrm_metadata.entities,
 cascade_delete boolean NOT NULL,
 PRIMARY KEY(field_id,position), UNIQUE(field_id,target_id)
);
CREATE TABLE mpcrm_metadata.definitions (
 factory boolean NOT NULL,
 section text NOT NULL CHECK(section IN ('definition/objects','definition/field-types','definition/catalogs','definition/messages','acl/roles','acl/objects','acl/admin','acl/files','protection/objects','protection/field-types')),
 entity_id uuid NOT NULL REFERENCES mpcrm_metadata.entities,
 format smallint NOT NULL CHECK(format IN (1,2)),
 revision integer NOT NULL CHECK(revision BETWEEN 1 AND 65535),
 PRIMARY KEY(factory,section,entity_id)
);
CREATE TABLE mpcrm_metadata.properties (
 factory boolean NOT NULL,
 section text NOT NULL,
 entity_id uuid NOT NULL,
 path text[] NOT NULL CHECK(cardinality(path)>0),
 field_id uuid REFERENCES mpcrm_metadata.entities,
 role_id uuid REFERENCES mpcrm_metadata.entities,
 attribute_id uuid REFERENCES mpcrm_metadata.entities,
 resource_id uuid REFERENCES mpcrm_metadata.entities,
 access_level text CHECK(access_level IN ('none','own','group','all')),
 action text,
 scope text CHECK(scope IN ('all','own','group','none')),
 flag boolean,
 label text,
 structured jsonb,
 CHECK(num_nonnulls(flag,label,structured)=1),
 PRIMARY KEY(factory,section,entity_id,path),
 FOREIGN KEY(factory,section,entity_id) REFERENCES mpcrm_metadata.definitions ON DELETE CASCADE
);
-- Publication replaces the graph under MVCC. Entity deletes check all four
-- foreign keys even after properties are deleted in the same transaction.
-- Avoid a scan of every old property version for each entity and reference.
CREATE INDEX ON mpcrm_metadata.properties (field_id) WHERE field_id IS NOT NULL;
CREATE INDEX ON mpcrm_metadata.properties (role_id) WHERE role_id IS NOT NULL;
CREATE INDEX ON mpcrm_metadata.properties (attribute_id) WHERE attribute_id IS NOT NULL;
CREATE INDEX ON mpcrm_metadata.properties (resource_id) WHERE resource_id IS NOT NULL;
CREATE TABLE mpcrm_metadata.index_members (
 index_id uuid NOT NULL,
 position integer NOT NULL,
 object_id uuid NOT NULL REFERENCES mpcrm_metadata.entities,
 field_id uuid NOT NULL REFERENCES mpcrm_metadata.entities,
 is_unique boolean NOT NULL,
 deduplicate boolean NOT NULL,
 PRIMARY KEY(index_id,position), UNIQUE(index_id,field_id)
);
-- Bind the typed graph to its revision independently of the authored
-- values. A dropped edge or a role retargeted to another valid UUID must
-- fail verification even if the textual keys still compile.
CREATE VIEW mpcrm_metadata.binding_receipt AS
SELECT sha256(convert_to(string_agg(binding, E'\n' ORDER BY binding COLLATE "C"), 'UTF8')) AS fingerprint
FROM (
 SELECT 'entity:' || row_to_json(e)::text AS binding FROM mpcrm_metadata.entities e
 UNION ALL SELECT 'relation:' || row_to_json(r)::text FROM mpcrm_metadata.relations r
 UNION ALL SELECT 'index:' || row_to_json(i)::text FROM mpcrm_metadata.index_members i
 UNION ALL SELECT 'definition:' || row_to_json(d)::text FROM mpcrm_metadata.definitions d
 UNION ALL SELECT 'grant:' || row_to_json(g)::text FROM (
   SELECT factory,section,entity_id,path,field_id,role_id,attribute_id,resource_id,action,scope,access_level
   FROM mpcrm_metadata.properties
   WHERE num_nonnulls(field_id,role_id,attribute_id,resource_id,action,scope,access_level)>0
 ) g
) AS graph;
