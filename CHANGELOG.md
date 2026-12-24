# Changelog

Notable changes to Roomtree. The format follows [Keep a Changelog](https://keepachangelog.com/), and
versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

### Added

- Users, the room tree, permissions and events, shared by all services
- User tokens signed by your backend, and an optional server key
- The `dashboard` service, with a directory of the running services
- The `chat` service: messages, threads, mentions, attachments and unread counts over HTTP
- The `drive` service: files and folders in rooms, kept in your own S3-compatible storage
- The `mail` service: people and rooms read, send and organise email in the mailboxes of your own mail server, without ever seeing a password
- Files from drive, or things from your own application, attached to chat messages
- Files from drive attached to emails, and received attachments saved to a room
- The `tasks` service: things to do in rooms, assigned to people, with chat messages, emails and files attached
- An example page, served by the Docker Compose example, in which you play four people
- A typed SDK for every service that also uploads files and directories, an integration guide and a Docker Compose example
