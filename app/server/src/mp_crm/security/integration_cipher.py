from mp_crm.core.config import Settings
from mp_crm.security.secret_cipher import SecretCipher


class IntegrationSecretCipher(SecretCipher):
    def __init__(self, settings: Settings) -> None:
        super().__init__(
            settings.file_storage_root / ".secrets" / "integration-webhooks.key"
        )
