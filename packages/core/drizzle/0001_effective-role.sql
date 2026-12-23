-- Highest role on the part of the path that starts at the access root.
create function effective_role(p_user text, p_path uuid[], p_access_root uuid)
returns room_role language sql stable as $$
  select max(m.role)
  from memberships m
  where m.user_id = p_user
    and m.room_id = any (p_path[array_position(p_path, p_access_root):])
$$;
