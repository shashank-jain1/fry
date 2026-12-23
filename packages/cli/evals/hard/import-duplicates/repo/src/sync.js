/** `theirs`: the contacts of the phone. See docs/decisions/0004-phone-sync.md. */
export function syncWithPhone(book, theirs) {
  for (const { id, ...contact } of theirs) {
    const ours = contact.emails.map((e) => book.findByEmail(e)).find(Boolean);
    if (!ours) book.add(contact);
    else if (contact.updatedAt > ours.updatedAt) book.update(ours.id, contact);
  }
}
