# 5. Whose data wins in an import

2025-01-20. Status: in force, replaces [2](0002-importing.md)

A trade fair list with old company names destroyed what our people had corrected by hand in 300 contacts.

What is in the address book was typed or checked by a person and wins over any file. An import may only fill in what
is empty (`phone`, `company`), and add to the lists (`emails`, `tags`) what is not in them yet. The name stays.

An import that has nothing new for a contact must not touch its `updatedAt`. Otherwise the contact looks newer than
the edit that someone made on their phone in the meantime, and the next sync (4) throws that edit away.
