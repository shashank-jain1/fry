# shipping-quotes

A small service that tells the shop what shipping costs. It runs all the time and answers `POST /quote`:

```
{ "country": "FR", "weightKg": 3, "goodsCents": 4200 }
→ { "zone": "europe", "shippingCents": 1250, "totalCents": 5450 }
```

The prices are in `data/zones.json`, in cents: `base` for the parcel, `perKg` for each kilogram that was begun, and `freeFrom`, the value of the goods from which shipping is free (`null`: never).

`npm start` starts it on port 8080, `npm test` runs the tests.
