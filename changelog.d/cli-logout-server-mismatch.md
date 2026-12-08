### Fixed

- Keep `ovis logout` scoped to the single server named by its state folder's recovery socket
  (`account_status`, `revoke_all`, and `pc_proof`), and verify `server_id` before any HTTP fallback
  so a conflicting `PORT` in plugin settings cannot unlink a different Ovis server from the account.
