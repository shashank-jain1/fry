# Contributing

We name fields one by one instead of copying whatever is there. That way nothing gets into the
save file or onto another device that we did not mean to put there. The price: a new field has
to be added wherever fields are named, and one that was forgotten is lost silently. Our users
have lost data to that twice, so please look twice.

`null` stands for "not set" in an optional field, everywhere inside. `undefined` in an update means
"leave it".
