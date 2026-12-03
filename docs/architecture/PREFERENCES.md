# Preferences

The [preference scope model](../../app/server/src/mp_crm/presentation/preference_scopes.py) combines factory defaults, instance overrides and per-user overrides. Stored overrides are sparse and grouped by scope. Global settings include appearance, localization and notifications. Object-scoped settings include table columns and widths, active views, kanban fields and calendar sizing.

The [preference service](../../app/server/src/mp_crm/presentation/preference_service.py) validates and persists the actor's settings. [Client preferences](../../app/client/src/core/preferences) resolve effective state and coordinate writes and feedback. Theme startup also uses a local theme cookie for initial rendering.

Every new preference needs a defined owner, scope, validation and default. [Configuration](CONFIGURATION.md) owns portable instance defaults, while each user's overrides stay attached to their account.
