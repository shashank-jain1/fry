# Installed to /usr/share/bash-completion/completions/linecheck
_linecheck() {
  local cur="${COMP_WORDS[COMP_CWORD]}"
  case "$cur" in
    -*) COMPREPLY=($(compgen -W "--max-line-length --tabs --max-file-size --format --cache --cache-limit --config --print-config --help" -- "$cur")) ;;
    *) COMPREPLY=($(compgen -f -- "$cur")) ;;
  esac
}
complete -F _linecheck linecheck
