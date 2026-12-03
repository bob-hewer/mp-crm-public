"""Service image value: original file, square crop and four private file variants."""

from math import isfinite
from uuid import UUID

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.errors import fail_value
from mp_crm.records.models import FieldDefinition

IMAGE_FIELD = "recordImage"
IMAGE_SIZES = (64, 128, 256, 1024)
CROP_TOLERANCE = 1.000001


def image_value(field: FieldDefinition, value: object) -> dict[str, object]:
    if not is_string_object(value) or set(value) != {"original", "crop", "variants"}:
        fail_value(f"Invalid image in '{field.key}'")
    variants, crop = value["variants"], value["crop"]
    if not is_string_object(variants) or set(variants) != {str(n) for n in IMAGE_SIZES}:
        fail_value("Image requires all four thumbnail sizes")
    for identity in [value["original"], *variants.values()]:
        if not isinstance(identity, str):
            fail_value("Image files must be UUIDs")
        try:
            if str(UUID(identity)) != identity:
                fail_value("Image files must be canonical UUIDs")
        except ValueError:
            fail_value("Invalid image file UUID")
    _validate_crop(crop)
    return value


def image_files(value: dict[str, object]) -> tuple[str, ...]:
    variants = value["variants"]
    if not is_string_object(variants):
        fail_value("Invalid image variants")
    return tuple(str(item) for item in [value["original"], *variants.values()])


def _validate_crop(crop: object) -> None:
    if not is_string_object(crop) or set(crop) != {"x", "y", "size"}:
        fail_value("Invalid image crop")
    for number in crop.values():
        if (
            type(number) not in {int, float}
            or not isinstance(number, (int, float))
            or not isfinite(number)
            or not 0 <= number <= 1
        ):
            fail_value("Image crop must use normalized coordinates")
    x, y, size = crop["x"], crop["y"], crop["size"]
    if (
        not isinstance(x, (int, float))
        or not isinstance(y, (int, float))
        or not isinstance(size, (int, float))
        or size <= 0
        or x + size > CROP_TOLERANCE
        or y + size > CROP_TOLERANCE
    ):
        fail_value("Image crop is outside its source")
