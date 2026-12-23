# Prices

- **Goods** is everything but gift cards. A gift card (`giftCard: true`) is money in another form, there is never
  anything off its price.
- Something off is always off the goods, never off the shipping (4.90 € for every order). Nor does the
  shipping count when we ask how large an order is.
- However much comes off, the goods never cost less than nothing.
- A part of a cent is rounded, half a cent up (`percentOf`).
- The receipt lists everything that came off, so that its lines add up to its total.
- **Refunds**: the customer gets back what they paid for an item: its price less its share of everything that came off the
  goods. What was agreed when ordering stays, whatever comes back later. Shipping is not refunded.

## Large orders

When the goods cost more than 100 €, 10% come off by themselves. With a coupon, what is left after the coupon counts, both
for the 100 € and for the 10%.

## Coupons

One for each order: a part (`percent`) or an amount (`cents`) off the goods. An unknown code is an error.
