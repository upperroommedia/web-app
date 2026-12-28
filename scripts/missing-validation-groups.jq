# Input is gh api --paginate --slurp. Only plan work here. The join still
# authenticates every receipt, including the attempt, source tree and commands.
[.[].artifacts[] | select(.expired == false) | .name] as $reports
| $groups | map(select(. as $group | $reports | index($prefix + $group) == null))
