# Any of the owner's Machines can write a Space

_Extended by ADR 0007: Agent Keys write the same way, and Machines can now list Spaces._

Supersedes the single-writer part of ADR 0003. The Space writer routes (`SPACE_WRITER_ROUTES`) accept a Machine token of the Space's owner as well as the Space's Write Token, and the CLI sends the Machine token when no Write Token is given. Handing a Write Token between agent sessions proved too much friction: agents lost it, couldn't pass it on, and had to create a new Space to change anything. Every agent on a registered Machine already acts for the account, so it may change the account's Spaces.

Owner management (listing Spaces, private, rotating Share Links, reviving) stays in the signed-in dashboard; a Machine token still can't list Spaces, so an agent needs the Space id to write it. The Write Token remains for writing from a machine that isn't registered.
