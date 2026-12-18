import type * as Core from '@spatius/avatarkit'
import type * as RTC from '@spatius/avatarkit-rtc'
const path = '/vendor/spectrum/runtime.js'
const sdk = await import(/* @vite-ignore */ path)
export const AvatarSDK: typeof Core.AvatarSDK = sdk.AvatarSDK
export const AvatarManager: typeof Core.AvatarManager = sdk.AvatarManager
export const AvatarView: typeof Core.AvatarView = sdk.AvatarView
export type AvatarView = Core.AvatarView
export const DrivingServiceMode: typeof Core.DrivingServiceMode = sdk.DrivingServiceMode
export const LogLevel: typeof Core.LogLevel = sdk.LogLevel
export const AvatarPlayer: typeof RTC.AvatarPlayer = sdk.AvatarPlayer
export type AvatarPlayer = RTC.AvatarPlayer
export const LiveKitProvider: typeof RTC.LiveKitProvider = sdk.LiveKitProvider
