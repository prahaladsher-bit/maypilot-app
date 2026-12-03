UPDATE platform_registry
SET integration_status='connector_implemented_not_verified',
    status_label='Connector implemented · acceptance test required',
    detail='Meta OAuth, Page discovery, linked Instagram discovery, signed webhook intake and feed publishing code are implemented on this feature branch. Keep connection/publishing disabled until real account tests and Meta app review are complete.',
    publishing_enabled=false,
    updated_at=now()
WHERE platform IN ('facebook','instagram');
