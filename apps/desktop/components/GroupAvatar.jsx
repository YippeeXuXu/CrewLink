import Avatar from './PixelAvatar.jsx';
import { groupGrid, groupMembers } from './group-avatar.js';

export default function GroupAvatar({ project, employees, userProfile, outgoingLinks, size = 40 }) {
  const members = groupMembers(project, employees, userProfile, outgoingLinks), { cellSize, columns } = groupGrid(members.length, size);
  return <span className="group-avatar" role="img" aria-label={`${project?.name ?? '项目'}群头像，${members.map(m => m.name).join('、')}`} style={{ width: size, height: size, '--group-cell': `${cellSize}px` }} data-columns={columns}>
    {members.map(member => <Avatar key={member.id} {...member} size={cellSize} />)}
  </span>;
}
