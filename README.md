# Bisque transfer tool

Plak de aanvullijst van het personeel, controleer het voorstel, en de tool maakt een concept-transfer aan
van Amstelveen naar Store Amsterdam.

## Env vars (Railway)
- SHOPIFY_CLIENT_ID en SHOPIFY_CLIENT_SECRET: uit het Dev Dashboard van de app (scopes: read_products, read_inventory, read_locations, read_inventory_transfers, write_inventory_transfers). De tool haalt zelf een token op en ververst die elke 24 uur.
- SHOPIFY_SHOP: bisquegolfdev.myshopify.com (standaard)
- ANTHROPIC_API_KEY: voor het verwerken van de vrije tekst
- APP_PASSWORD: wachtwoord voor de pagina (gebruikersnaam mag alles zijn)
- ORIGIN_LOCATION_ID / DEST_LOCATION_ID: standaard Amstelveen en Store Amsterdam

## Start
npm install && npm start
