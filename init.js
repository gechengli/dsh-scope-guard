#!/usr/bin/env node
import { copyFileSync, constants } from 'node:fs'
if (process.argv.length !== 3 || process.argv[2] !== 'init') {
  console.error('Usage: dsh-scope-guard init')
  process.exitCode = 2
} else {
  try {
    copyFileSync(new URL('./default.yaml', import.meta.url), '.dsh-scope.yaml', constants.COPYFILE_EXCL)
    console.log('Created .dsh-scope.yaml')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
