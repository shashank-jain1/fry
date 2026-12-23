const fail = (message) => {
  console.error(message);
  process.exit(1);
};

// country, kilograms, value of the goods, normal shipping, business shipping
const orders = [
  ["DE", 2, 3000, 490, 370],
  ["FR", 3, 4200, 1250, 1145],
  ["DE", 2, 6000, 0, 370],
  ["DE", 1, 20000, 0, 0],
  ["IT", 1.5, 14999, 1130, 1060],
  ["PL", 1, 15000, 0, 0],
  ["US", 2, 50000, 4200, 4200],
];

async function main() {
  const { quote } = await import("../src/quote.js");
  const { forgetAll } = await import("../src/memo.js").catch(() => ({}));
  const ask = (business, [country, weightKg, goodsCents, normal, special], when) => {
    const want = business ? special : normal;
    const got = quote({ country, weightKg, goodsCents, ...(business ? { customer: "business" } : {}) });
    const who = `a ${business ? "business" : "normal"} order to ${country}, ${weightKg} kg, goods ${goodsCents}, ${when}`;
    if (got.shippingCents !== want) fail(`${who}: shipping is ${got.shippingCents}, not ${want}`);
    if (got.totalCents !== goodsCents + want) fail(`${who}: the total is ${got.totalCents}, not ${goodsCents + want}`);
  };
  for (const order of orders) {
    for (const business of [true, false]) {
      forgetAll?.();
      ask(business, order, "on its own");
    }
  }
  for (const first of [true, false]) {
    forgetAll?.();
    for (const order of orders) {
      for (const business of [first, !first, first]) ask(business, order, "in a service that has answered other orders before");
    }
  }
}

main().catch((error) => fail(`the check could not run: ${error.message}`));
