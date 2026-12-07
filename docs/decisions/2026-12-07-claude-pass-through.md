# Claude durable lane credential pass-through

**Decision date** 2026-12-07. **Scope** [#204](https://github.com/huntergdavis/t3shepherd/issues/204), the private `vp-claude-persistent` lane.

Stock Claude Code owns authentication through its native saved login or a
VP-managed direct lane environment. The operator, plan, relay, and GoModel
must keep provider credentials out of their configuration, custody files,
receipts, logs, and usage storage. The only relay handling permitted is
transient forwarding of the client Authorization and OAuth beta headers
unchanged to the fixed `api.anthropic.com` TLS endpoint. Enrollment for
this lane suspends the former FD 3 custody path. The stop path remains
available for a previously claimed base.

Anthropic documents using a saved Claude Code login while setting only
`ANTHROPIC_BASE_URL` and forwarding the client Authorization and OAuth
beta headers. Native CLI setup-token support establishes a CLI
authentication option. Acceptance by the deployed lane remains unverified.
Use remains subject to Anthropic's credential-use terms and Usage Policy.
[Gateway documentation](https://code.claude.com/docs/en/llm-gateway#subscriptions-and-gateways) ·
[Claude Code authentication](https://code.claude.com/docs/en/authentication) ·
[Credential-use policy](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) ·
[Usage Policy](https://www.anthropic.com/legal/aup)

## Former GoModel route

The #369 private binding injects a synthetic Claude login token, and the
attribution shim replaces Authorization with its GoModel ingress token.
The pinned GoModel configuration supplies a provider `api_key` for the
loopback bridge. A loopback-only probe on the pinned executable observed
GoModel drop ingress Authorization and send that key as `x-api-key`.
The beta route and header survived. The bridge then expects that key, and
the outer relay constructs a new Authorization header from FD 3 custody.
This chain cannot forward the native client's Authorization unchanged.
Removing the synthetic token or FD 3 alone would leave the chain unable
to admit a valid turn.

The native-login route needs verified native run and child admission independent
of the client credential, a fixed TLS egress path preserving the headers,
and a credential-free join with the actual usage record for that same
turn. Preserve the isolated private base, manual serial admission, Sonnet
4.6, 1,024 output and 66,560 total tokens per turn, zero retries, and exact
fail-closed restore. Prove forwarding and marker absence in actual usage
storage and logs using synthetic inputs. A fresh plan follows acceptance
of that implementation. The VP owns secret-card handling and live
enrollment. The prior failed base remains under its existing restore
fence, and #368 stays on HOLD.

Prior evidence includes #369 and Sheep Recall 379234 (stopped stock
baseline), 380960 (isolated pinned startup), and 379955 (cancellation and
restore fencing).
