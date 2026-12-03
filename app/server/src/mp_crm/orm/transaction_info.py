"""Release explicitly owned session values when the outer transaction ends."""

from typing import cast

from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session, SessionTransaction

_KEYS = "mp_crm_transaction_info_keys"


def set_transaction_info(session: AsyncSession, key: str, value: object) -> None:
    if session.sync_session.get_transaction() is None:
        message = "Transaction-owned state requires an active transaction"
        raise RuntimeError(message)
    keys = cast("set[str]", session.info.setdefault(_KEYS, set[str]()))
    keys.add(key)
    session.info[key] = value


@event.listens_for(Session, "after_transaction_end")
def _release(session: Session, transaction: SessionTransaction) -> None:
    if transaction.parent is not None:
        return
    for key in cast("set[str]", session.info.pop(_KEYS, set[str]())):
        session.info.pop(key, None)
