# Testing a service or an API like a real user

The user is another program, or a person with `curl`. Test through the same door: real requests to the
running service, not calls to its functions.

- Launch the service with `run-<unit>`, with the database and the other services it needs.
- Send the requests a client would, in the order a client would: create, read back, change, read again.
  Sign in the way a client does, with a test user or a test key, never by skipping the check.
- Check the answers' bodies, not only their status codes, and then check the effect: the row is there, the
  message was sent, the next read shows the change.
- Send one request a real client gets wrong, such as a missing field or a stale token, and check the
  service answers it the way its contract says.
- Read the service's log for the requests you sent: an error logged behind a 200 is a finding.
- The evidence is the requests and the answers, such as "POST /v1/feeds returned 201 with id 7, and GET
  /v1/feeds then listed it".
- In the Proof section, show each request and its answer in a code block, cut to the lines that matter, with the
  read that shows the effect after it.
