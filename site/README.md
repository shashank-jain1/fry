# Fry's website

The site at fry.theshashankjain.com. Plain HTML, CSS and JavaScript: no framework, nothing to install.

```bash
node site/build.mjs            # writes site/dist
node site/build.mjs --serve    # http://localhost:4310, built again at each page load
```

| | |
|---|---|
| `pages/` | One file for each page. The first line holds its address, title and description |
| `layout.html` | What every page shares: head, navigation, Fry himself |
| `questions.json` | The questions page, its search data and part of `llms.txt`, from one place |
| `assets/js/forms.js` | What the fries can turn into. A new form is a list of lines |
| `assets/js/fries.js` | How they move and how they are drawn |
| `assets/js/toys.js` | The parts you can play with |
| `public/` | Copied as it is: icon, share picture, `robots.txt`, server settings (`.htaccess`) |

A form is used with `<div class="stage" data-form="moon"></div>`. What Fry says is `data-say` on a section. The build also writes `sitemap.xml`, `llms.txt` and the structured data, with the version from `packages/cli/package.json`.

Everything the site says about Fry must be true in the user docs. To put it online, build it and upload what is in `site/dist` (the hidden `.htaccess` too) to the subdomain's folder at Hostinger.
