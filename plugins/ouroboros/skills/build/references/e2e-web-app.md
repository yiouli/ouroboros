# Testing a web app like a real user

A user opens the app in a browser, signs in, clicks and reads. Test the change the same way.

- Launch the app with `run-<unit>`, in the place that skill names. Its driver shows how to open a page and
  sign in as a test user.
- Drive a real browser, headless: open the page the change touches, do the steps a user would (type, click,
  submit, navigate away and back), and wait for what the user would wait for.
- Save a screenshot after each step that matters, and read it. A page that returns 200 can still be blank
  or broken.
- Cover the signed-out and the signed-in view when the change touches both, and one way the user can get it
  wrong, such as an empty form.
- Read the browser's console and the failed network requests: an error there is a finding even when the
  page looks right.
- The evidence is the screenshots and what they show, such as "the cart page lists both items and the total
  is 42.00".
- In the Proof section, show the screenshots themselves, a grid of them in a table when the change has several
  states, and an animated slideshow when the criterion is about something that moves. `proof.md` says how to record and post them.
