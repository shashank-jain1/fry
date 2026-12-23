# Links to our pages

People link to the handbook from tickets, mails and chats, and the pages link to each other. We do not break those links.

- The address of a page comes from its title, `/handbook/<title>`. It is given once and never changes, and two pages
  with the same title are refused when the site is built, so that nobody's link leads to another page.
- A heading's id comes from its text. `slugify` makes both.
- An id that works today keeps leading to the same heading. Where several headings have the same text, that is the
  first of them, since that is where browsers go.
- An id is used once on a page, whatever the headings are called.
- The page, its contents and the search index speak of the same ids. The contents leave out the deeper headings and the
  search index has a section for each heading, but both take their links from the page as a whole.
- `checkLinks` reports links to a page or a heading that does not exist. It runs before we publish.
