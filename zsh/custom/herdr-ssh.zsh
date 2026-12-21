# herdr panes keep the SSH_* vars of whichever shell started the server, and
# local and remote clients share the same panes. Before each prompt, copy SSH_*
# from a herdr client attached to this session over SSH, or clear them when
# only local clients are attached. SSH_AUTH_SOCK is left alone (herdr proxies it).

[[ -n $HERDR_ENV ]] || return 0

_herdr_ssh_sync() {
  emulate -L zsh
  local session=${HERDR_SESSION:-default} f pid client_session i
  local -a cmd env
  local conn= cli= tty=

  # Scan /proc directly: ~4ms vs ~30ms for pgrep.
  for f in /proc/<->/comm(N); do
    [[ $(<$f) == herdr ]] 2>/dev/null || continue
    pid=${${f%/comm}#/proc/}
    { cmd=(${(0)"$(</proc/$pid/cmdline)"}); env=(${(0)"$(</proc/$pid/environ)"}) } 2>/dev/null || continue
    (( ${cmd[(I)server]} )) && continue        # the server itself
    (( ${env[(I)HERDR_ENV=*]} )) && continue   # herdr CLI calls made from inside a pane

    i=${cmd[(i)--session]}
    client_session=${cmd[i+1]:-default}
    [[ $client_session == $session ]] || continue

    conn=${${(M)env:#SSH_CONNECTION=*}#SSH_CONNECTION=}
    if [[ -n $conn ]]; then
      cli=${${(M)env:#SSH_CLIENT=*}#SSH_CLIENT=}
      tty=${${(M)env:#SSH_TTY=*}#SSH_TTY=}
      break
    fi
  done

  if [[ -n $conn ]]; then
    export SSH_CONNECTION=$conn SSH_CLIENT=$cli
    if [[ -n $tty ]]; then export SSH_TTY=$tty; else unset SSH_TTY; fi
  else
    unset SSH_CONNECTION SSH_CLIENT SSH_TTY
  fi
}

# Run before starship's precmd so the prompt sees the updated vars.
precmd_functions=(_herdr_ssh_sync ${precmd_functions:#_herdr_ssh_sync})
