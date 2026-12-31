import test from 'node:test'
import assert from 'node:assert/strict'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import type {Message} from '../src/bridge/api'
import {initializeLanguage,uiLanguage,uiText} from '../src/bridge/locale'

test('English launch localizes the shared navigation, action summaries and management without translating user data',async()=>{
  assert.equal(uiLanguage,'zh-CN')
  assert.equal(uiText('中文','English'),'中文')
  initializeLanguage('en')
  const {pages}=await import('../src/renderer/app/Sidebar')
  const {stepState,activityRows,actionLabel}=await import('../src/renderer/features/conversation/activity')
  const {DocumentReview}=await import('../src/renderer/features/management/RepositoryActions')
  const {explain}=await import('../src/renderer/ui/common')
  assert.deepEqual(pages.map(([id])=>id),['console','automations','worktrees','resources','settings'])
  assert.deepEqual(pages.map(([,title])=>title),['Workbench','Automation','Worktree','Resources','Settings'])
  assert.match(explain(Error('SSH_HOST_KEY_CHANGED')),/fingerprint changed/i)
  assert.match(explain(Error('UPDATE_STALE')),/Check again/)
  assert.match(explain(Error('CLOUD_DRAFTS_CHANGED')),/still signed in/)
  const row:Message={type:'commandExecution',turnId:'t',id:'one',text:'$ rg pattern'}
  assert.equal(actionLabel(row).verb,'Search')
  assert.equal(stepState({...row,status:'failed'},false),'Failed')
  const rows=activityRows([row,{...row,id:'two'}],'t',new Map())
  const summary=rows.find(r=>r.kind==='heading')
  assert.equal(summary?.title,'Ran 2 commands')
  const html=renderToStaticMarkup(createElement(DocumentReview,{
    review:{mode:'commit',token:'review',branch:'topic',commit:{changes:[],requiresDecision:false,protectedPaths:[],localSymlinkPaths:[]},
      files:[{path:'原文.md',contentHash:'a'.repeat(64),supportedActions:['ignore','delete','track','artifact']}],owners:[]},
    submit:()=>null
  }))
  assert.match(html,/原文\.md/)
  assert.match(html,/Archive and track/)
  assert.doesNotMatch(html,/归档|已选/)
})
