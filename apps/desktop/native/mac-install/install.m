#import <AppKit/AppKit.h>
#import <Security/Security.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int failed(NSString *detail) {
    fprintf(stderr, "%s\n", detail.UTF8String);
    return 20;
}

static BOOL otherInstanceIsRunning(NSString *identifier) {
    for (NSRunningApplication *app in [NSRunningApplication runningApplicationsWithBundleIdentifier:identifier]) {
        if (app.processIdentifier != getppid() && !app.terminated) return YES;
    }
    return NO;
}

static NSError *verifyBundle(NSURL *bundle) {
    SecStaticCodeRef code = NULL;
    OSStatus result = SecStaticCodeCreateWithPath((__bridge CFURLRef)bundle, kSecCSDefaultFlags, &code);
    CFErrorRef detail = NULL;
    if (result == errSecSuccess) {
        result = SecStaticCodeCheckValidityWithErrors(code,
            kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSCheckNestedCode, NULL, &detail);
        CFRelease(code);
    }
    if (detail) return CFBridgingRelease(detail);
    return result == errSecSuccess ? nil : [NSError errorWithDomain:NSOSStatusErrorDomain code:result userInfo:nil];
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 1) return failed(@"安装参数无效");
        NSURL *binary = [NSURL fileURLWithPath:[[NSString stringWithUTF8String:argv[0]] stringByResolvingSymlinksInPath]];
        NSURL *source = binary.URLByDeletingLastPathComponent.URLByDeletingLastPathComponent.URLByDeletingLastPathComponent;
        NSBundle *bundle = [NSBundle bundleWithURL:source];
        NSString *identifier = bundle.bundleIdentifier;
        if (![identifier isEqualToString:@"org.cwnupaa.proctor"]) return failed(@"客户端标识校验失败");
        NSString *name = bundle.infoDictionary[@"CFBundleName"];
        if (![name isKindOfClass:NSString.class] || !name.length || ![name.lastPathComponent isEqualToString:name] || [name hasPrefix:@"."]) {
            return failed(@"安装包名称无效");
        }
        name = [name stringByAppendingPathExtension:@"app"];
        if (otherInstanceIsRunning(identifier)) return 10;

        NSFileManager *files = NSFileManager.defaultManager;
        NSURL *applications = [NSURL fileURLWithPath:@"/Applications" isDirectory:YES];
        NSURL *personalApplications = [[NSURL fileURLWithPath:NSHomeDirectory() isDirectory:YES] URLByAppendingPathComponent:@"Applications" isDirectory:YES];
        NSURL *target = [applications URLByAppendingPathComponent:name isDirectory:YES];
        NSURL *personalTarget = [personalApplications URLByAppendingPathComponent:name isDirectory:YES];
        struct stat entry;
        if (lstat(target.path.fileSystemRepresentation, &entry) != 0 && errno == ENOENT &&
            (lstat(personalTarget.path.fileSystemRepresentation, &entry) == 0 || ![files isWritableFileAtPath:applications.path])) {
            applications = personalApplications;
            target = personalTarget;
        }
        BOOL replacing = lstat(target.path.fileSystemRepresentation, &entry) == 0;
        if (replacing && (!S_ISDIR(entry.st_mode) || ![[NSBundle bundleWithURL:target].bundleIdentifier isEqualToString:identifier])) {
            return failed(@"安装位置已有其他应用，请在 Finder 中确认后重试");
        }
        if (!replacing && errno != ENOENT) return failed(@"无法检查原安装位置");

        NSError *detail = nil;
        if (![files createDirectoryAtURL:applications withIntermediateDirectories:YES attributes:nil error:&detail]) return failed(detail.localizedDescription);
        NSURL *pattern = [applications URLByAppendingPathComponent:@".proctor-install.XXXXXX"];
        char *temporary = strdup(pattern.fileSystemRepresentation);
        if (!temporary) return failed(@"无法创建临时安装目录");
        NSURL *stage = mkdtemp(temporary) ? [NSURL fileURLWithFileSystemRepresentation:temporary isDirectory:YES relativeToURL:nil] : nil;
        free(temporary);
        if (!stage) return failed(@"无法创建临时安装目录，请在 Finder 中将客户端安装到“应用程序”");

        NSURL *candidate = [stage URLByAppendingPathComponent:name isDirectory:YES];
        if ([files copyItemAtURL:source toURL:candidate error:&detail]) detail = verifyBundle(candidate);
        else if (!detail) detail = [NSError errorWithDomain:NSPOSIXErrorDomain code:EIO userInfo:nil];
        if (!detail && otherInstanceIsRunning(identifier)) {
            [files removeItemAtURL:stage error:NULL];
            return 10;
        }
        if (!detail && replacing) {
            struct stat current;
            if (lstat(target.path.fileSystemRepresentation, &current) != 0 || current.st_dev != entry.st_dev || current.st_ino != entry.st_ino) {
                detail = [NSError errorWithDomain:NSPOSIXErrorDomain code:EBUSY userInfo:nil];
            }
        }
        // A partial copy or failed verification cannot remove the installed client.
        if (!detail && renamex_np(candidate.path.fileSystemRepresentation, target.path.fileSystemRepresentation, replacing ? RENAME_SWAP : RENAME_EXCL) != 0) {
            detail = [NSError errorWithDomain:NSPOSIXErrorDomain code:errno userInfo:nil];
        }
        [files removeItemAtURL:stage error:NULL];
        if (detail) return failed(detail.localizedDescription);
        printf("%s\n", target.path.fileSystemRepresentation);
        return 0;
    }
}
