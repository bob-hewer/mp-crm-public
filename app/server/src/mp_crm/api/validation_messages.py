"""Localized presentation of declared validation fields and fixed reasons."""

_RULE_KEYS = {
    "must be a UUID": "Uuid",
    "has no available numbers": "NumbersExhausted",
    "is generated and cannot be supplied": "CalculatedField",
    "is not editable under its current rule": "ConditionReadOnly",
    "cannot be null": "Required",
    "must be an integer": "Integer",
    "must be a string": "Text",
    "must be boolean": "Boolean",
    "must be a decimal string": "DecimalText",
    "must be a finite decimal": "FiniteDecimal",
    "must be a plain exact currency string": "Currency",
    "must be an array of strings": "ArrayText",
    "must be an email address": "Email",
    "must be a valid email address": "Email",
    "must be a phone number string": "PhoneText",
    "must be a valid international phone number": "Phone",
    "must be an HTTP or HTTPS URL": "Url",
    "must be one configured enum option": "Option",
    "contains an unknown enum option": "Option",
    "must be an ISO date": "Date",
    "must be an ISO datetime with timezone": "Timestamp",
    "requires timezone": "Timestamp",
    "must be supported non-negative whole seconds": "Duration",
    "is below its minimum": "BelowMinimum",
    "is above its maximum": "AboveMaximum",
    "exceeds its native text length": "TextLong",
    "is longer than maxLength": "TextLong",
    "is shorter than minLength": "TextShort",
    "contains fewer than minItems": "ListShort",
    "contains more than maxItems": "ListLong",
    "exceeds the supported array size": "ListLong",
    "exceeds PostgreSQL bigint range": "NumberRange",
    "exceeds PostgreSQL numeric capacity": "NumberRange",
    "exceeds configured decimal precision": "DecimalPrecision",
    "can only be changed by a domain command": "ManagedField",
    "is archived": "ArchivedField",
    "is calculated and cannot be supplied": "CalculatedField",
    "is read-only after creation": "ReadOnlyField",
    "Change task board placement through the distribution command": "TaskPlacement",
    "A restricted predecessor constrains this schedule": "CalendarPredecessor",
    "All-day duration requires whole days": "CalendarAllDayDuration",
    "allDay must be boolean": "Boolean",
    "Calendar date boundaries are inconsistent": "CalendarDateBoundaries",
    "Calendar date does not exist": "Date",
    "Calendar date must be YYYY-MM-DD": "Date",
    "Calendar interval is outside the supported date range": "CalendarRange",
    "Calendar points require a time of day": "CalendarTime",
    "Calendar range must be positive and at most 366 days": "CalendarMaxDays",
    "Calendar time must be RFC3339 with an explicit offset": "Timestamp",
    "Date events require a positive all-day interval": "CalendarAllDayInterval",
    "Duration mapping requires exact whole seconds": "CalendarWholeSeconds",
    "Duration must match the supplied start and end": "CalendarDurationMismatch",
    "Event duration must be positive": "CalendarPositiveDuration",
    "Event end must follow start": "CalendarEndsAfterStart",
    "Event interval requires positive whole seconds": "CalendarPositiveSeconds",
    "Invalid calendar time": "CalendarTime",
    "Invalid calendar timeZone": "CalendarTimeZone",
    "Unknown calendar timeZone": "CalendarTimeZone",
    "Task dependencies cannot contain a scheduling cycle": "CalendarCycle",
    "Task interval is outside the supported date range": "CalendarRange",
    "The available task types cannot represent a milestone": "CalendarMilestone",
    "The parent cannot accommodate a positive task interval": "CalendarParentInterval",
    "The successor interval cannot fit within its deadline": "CalendarSuccessorLimit",
    "This datetime calendar has no all-day field": "CalendarAllDayField",
    "This deadline cannot accommodate the selected interval": "CalendarDeadline",
}


def validation_message(key: str, field: str | None) -> dict[str, object]:
    return {"key": key, "values": [], "row": None, "field": field}


def rule_message(rule: str, field: str | None) -> dict[str, object]:
    key = _RULE_KEYS.get(rule)
    if key is not None:
        return validation_message(f"apiValidation{key}", field)
    # ValidationRuleError accepts developer-authored diagnostics only.
    return {**validation_message("recordFieldValidation", field), "values": [rule]}
