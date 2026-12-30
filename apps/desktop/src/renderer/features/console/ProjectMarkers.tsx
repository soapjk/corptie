import { uiText } from '../../../bridge/locale'
import { GitBranch } from 'lucide-react'
import type { Project, TitleDevice } from '../../../bridge/api'
import { DeviceBadge } from '../../ui/DeviceBadge'
import { projectTarget } from './inventory'

export function ProjectMarkers({ project, device = project?.device }: { project?: Project; device?: TitleDevice }) {
  const branch = project && projectTarget(project)
  const chars = branch && branch.length > 17 ? Array.from(branch) : undefined
  const short = chars && chars.length > 17 ? chars.slice(0, 7).join('') + '…' + chars.slice(-9).join('') : branch
  return <>
    {branch && <span className="project-branch" role="img" aria-label={uiText('目标分支 ', "Target branch ") + branch} title={uiText('目标分支 ', "Target branch ") + branch}>
      <GitBranch size={11} aria-hidden="true"/><span className="clip">{short}</span>
    </span>}
    {device && <span className="project-device" role="img" aria-label={device.name} title={device.name}>
      <DeviceBadge id={device.id} icon={device.icon} side={20}/>
    </span>}
  </>
}
