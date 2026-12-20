import { lookup } from 'node:dns'
import type { LookupFunction } from 'node:net'
import { isIP } from 'node:net'
import type { DeploymentPolicyGuard } from '../../kernel/deployment-policy.ts'
import { isAlwaysBlockedMetadataHost, isAlwaysForbiddenIp, stripIpv6Brackets } from '../../kernel/ip-address-guard.ts'
import { VoiceServiceError } from './bailian-voice-config.ts'

export const speechLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error || !addresses.length || addresses.some(entry => isAlwaysForbiddenIp(entry.address))) {
      callback(new Error('Speech endpoint address rejected'), '', 4)
    } else if (options.all) {
      callback(null, addresses)
    } else {
      callback(null, addresses[0]!.address, addresses[0]!.family)
    }
  })
}

export function resolveSpeechEndpoint(policy: DeploymentPolicyGuard | undefined, id: string | undefined, protocols: readonly string[]): URL {
  const address = id ? policy?.getRegisteredEndpoint('speech', id) : undefined
  if (!address) throw new VoiceServiceError('VOICE_PROVIDER_UNCONFIGURED', 'A registered speech endpoint is required')
  policy?.assertRegisteredEndpoint('speech', address)
  const url = new URL(address)
  const host = stripIpv6Brackets(url.hostname)
  if (!protocols.includes(url.protocol) || url.username || url.password || url.hash
    || isAlwaysBlockedMetadataHost(host) || (isIP(host) !== 0 && isAlwaysForbiddenIp(host))) {
    throw new VoiceServiceError('VOICE_PROVIDER_UNCONFIGURED', 'Speech endpoint configuration is invalid')
  }
  return url
}
