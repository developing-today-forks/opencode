# provider

## GET /api/provider

Retrieve active AI providers, each with its resolved models, so clients can show provider availability and configuration and discover models per provider.

Returns: `{ location: Location.PublicRef; data: Provider.InfoWithModels[] }`

## GET /api/provider/{providerID}

Retrieve a single AI provider with its resolved models so clients can inspect its availability, endpoint settings, and model catalog.

Returns: `{ location: Location.PublicRef; data: Provider.InfoWithModels }`

## Types

- `Location.PublicRef`: `{ directory: string }`
- `Provider.InfoWithModels`: `{ id, canonical, integrationID, instanceOf, name, activation, package, compatibility, settings, headers, body, experimental, models }`
