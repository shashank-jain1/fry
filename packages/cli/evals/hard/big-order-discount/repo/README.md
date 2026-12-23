# teashop

The checkout of a small shop. Amounts are whole cents.

```js
const shop = createShop({ coupons: { SPRING: { percent: 20 }, MINUS5: { cents: 500 } } });
const cart = { items: [{ name: "Assam", cents: 1250, quantity: 2 }], coupon: "SPRING" };
shop.quote(cart); // what it would cost
const { id } = shop.order(cart);
shop.receipt(id); // text for the customer
shop.refund(id, [0]); // what the customer gets back for these items
```

The rules are in [docs/prices.md](docs/prices.md).
