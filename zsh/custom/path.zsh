# Load dotfiles binaries
export PATH="$DOTFILES/bin:$PATH"

# Load custom binaries
export PATH="$HOME/bin:$PATH"

# Load Node global installed binaries
export PATH="$HOME/.node/bin:$PATH"

# Make sure coreutils are loaded before system commands
# I've disabled this for now because I only use "ls" which is
# referenced in my aliases.zsh file directly.
#export PATH="$(brew --prefix coreutils)/libexec/gnubin:$PATH"


export PATH="$HOME/.cache/.bun/bin:$PATH"

export PATH="$HOME/.local/bin:$PATH"

