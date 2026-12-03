# Configuration

Administrators author a configuration bundle or individual source resources. A bundle contains object definitions, layouts, navigation, translations, catalogs, pipelines, instance preferences and authored workflow resources. The [bundle parser](../../app/server/src/mp_crm/core/configuration/bundle.py) validates and canonicalizes these inputs, including references between resources. The client editor reconciles staged changes against the applied revision. A stale base revision requires reconciliation.

The [source document mapping](../../app/server/src/mp_crm/core/configuration/resource_documents.py) groups object files under `objects/<key>/`, layouts under the owning object, and global navigation in `navigation/main.json`. Global translations use `i18n/<locale>/common.json`. Object translations live with the object. The bundle format and source tree use the same validated resource model.

The [administration service](../../app/server/src/mp_crm/core/configuration/administration.py) exposes a plan before publication and shares the activation path with file-based changes. Publication checks managed factory boundaries, computes schema impact and makes the validated model available to consumers. Planning may identify operations requiring an explicit schema rebuild or a specialized retirement path.

The [source archive](../../app/server/src/mp_crm/resources/source_archive.py) manages resource files. The [metadata checkpoint](../../app/server/src/mp_crm/resources/metadata_checkpoint.py) stores a committed `.applied` snapshot and a digest pointer in `.applied.json`, with a publication journal for recovery. Model consumers depend on the applied generation. See [schema evolution](SCHEMA.md) and [configuration transfer](CONFIGURATION_TRANSFER.md).
