"""Representative typed inputs for rehearsing authored workflow mappings."""

from uuid import UUID

from pydantic import JsonValue

MOCK_ID = str(UUID(int=1))


def mock_arguments(config: dict[str, JsonValue]) -> dict[str, JsonValue]:
    """Preserve literal configuration; substitute only symbolic runtime inputs."""

    def value(raw: JsonValue, key: str, path: str) -> JsonValue:
        if isinstance(raw, dict):
            if set(raw) in ({"$ref"}, {"$expr"}, {"$template"}):
                samples: dict[str, JsonValue] = {
                    "recordId": MOCK_ID,
                    "targetId": MOCK_ID,
                    "assigneeId": MOCK_ID,
                    "expectedVersion": 1,
                    "limit": 1,
                    "offset": 0,
                    "left": [] if config.get("operator") == "contains" else 0,
                    "right": 0,
                    "items": [],
                    "filters": [],
                    "fields": [],
                    "url": "https://workflow.invalid/",
                    "method": "POST",
                    "timeoutSeconds": 10,
                    "timeZone": "UTC",
                    "listId": MOCK_ID,
                    "boardId": MOCK_ID,
                    "stageId": MOCK_ID,
                    "typeId": MOCK_ID,
                    "sourceBoardId": MOCK_ID,
                    "responsibleId": MOCK_ID,
                    "anySource": False,
                    "boardRevision": 1,
                    "key": "workflow_" + path.replace(".", "_"),
                }
                return samples.get(key, "Mock value")
            return {
                name: value(item, name, f"{path}.{name}") for name, item in raw.items()
            }
        if isinstance(raw, list):
            return [
                value(item, key, f"{path}.{index}") for index, item in enumerate(raw)
            ]
        return raw

    return {key: value(raw, key, key) for key, raw in config.items()}
