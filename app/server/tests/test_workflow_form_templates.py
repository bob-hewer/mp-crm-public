from unittest.mock import patch
from uuid import uuid4

from mp_crm.core.workflows.definition import Definition
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.form_templates import prepare_form, preview_form
from mp_crm.orm.workflows.prepared import PreparedWorkflowCatalogue
from mp_crm.orm.workflows.prepared_codec import decode, encode


def test_prepared_wire_form_keeps_static_controls_and_renders_per_run_names() -> None:
    definition = Definition.model_validate(
        {
            "name": "Prompt",
            "trigger": {"kind": "action", "object_key": "Test"},
            "graph": {
                "nodes": [
                    {"id": "start", "label": "Start", "kind": "trigger"},
                    {
                        "id": "form",
                        "label": "Prompt",
                        "kind": "form",
                        "config": {
                            "delivery": "inline",
                            "title": {"$ref": "trigger.name"},
                            "fields": [
                                {
                                    "key": "fixed",
                                    "label": "Static",
                                    "kind": "short_text",
                                },
                                {
                                    "key": {"$ref": "trigger.key"},
                                    "label": {"$ref": "trigger.name"},
                                    "kind": "short_text",
                                },
                            ],
                        },
                    },
                ],
                "edges": [{"source": "start", "target": "form"}],
            },
        }
    )
    catalogue = PreparedWorkflowCatalogue()
    catalogue.restore(
        "revision", (PublishedWorkflow(uuid4(), uuid4(), definition),), {}
    )
    payload = encode(catalogue)
    with patch(
        "mp_crm.core.workflows.form_templates._prepare",
        side_effect=AssertionError("recompiled"),
    ):
        restored = (
            decode(payload)
            .matching("Test", ("action",))[0]
            .definition.graph.node("form")
        )
        preview = preview_form(restored)
        assert preview["title"] == "Prompt"
        assert "Mock value" not in str(preview)
        form = prepare_form(restored)
        for key in ("subject", "contact"):
            spec = form.render({"trigger": {"name": key.title(), "key": key}}, None)
            assert spec.title == key.title()
            assert [(f.key, f.label) for f in spec.fields] == [
                ("fixed", "Static"),
                (key, key.title()),
            ]
