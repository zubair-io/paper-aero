#import <UIKit/UIKit.h>

// Older single-window hosts create their window during didFinishLaunching.
// Delay that callback until UIKit has connected a scene on physical devices.
static Class legacyDelegate;
@interface PaperScene : UIResponder <UIWindowSceneDelegate>
@property(nonatomic, strong) id<UIApplicationDelegate> original;
@end
@implementation PaperScene
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session
      options:(UISceneConnectionOptions *)options {
    self.original = [[legacyDelegate alloc] init];
    [self.original application:UIApplication.sharedApplication didFinishLaunchingWithOptions:nil];
}
@end
@interface PaperApplication : UIResponder <UIApplicationDelegate>
@end
@implementation PaperApplication
- (UISceneConfiguration *)application:(UIApplication *)application
 configurationForConnectingSceneSession:(UISceneSession *)session
 options:(UISceneConnectionOptions *)options {
    UISceneConfiguration *configuration = [[UISceneConfiguration alloc] initWithName:nil sessionRole:session.role];
    configuration.delegateClass = PaperScene.class;
    return configuration;
}
@end
static int paper_start(int argc, char **argv, NSString *principal, NSString *name) {
    Class delegate = NSClassFromString(name);
    if ([delegate instancesRespondToSelector:@selector(application:didFinishLaunchingWithOptions:)] &&
        ![delegate instancesRespondToSelector:@selector(application:configurationForConnectingSceneSession:options:)]) {
        legacyDelegate = delegate;
        name = NSStringFromClass(PaperApplication.class);
    }
    return UIApplicationMain(argc, argv, principal, name);
}
#define UIApplicationMain paper_start
// A sandboxed app receives only the reviewed sample files. Preserve existing documents.
#define main paper_spike_main
#include "entry.m"
#undef main
int main(int argc, char **argv) {
    @autoreleasepool {
        NSFileManager *fm = NSFileManager.defaultManager;
        NSURL *samples = [NSBundle.mainBundle URLForResource:@"Documents" withExtension:nil];
        NSURL *docs = [fm URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject;
        if (samples && docs) {
            for (NSURL *file in [fm contentsOfDirectoryAtURL:samples includingPropertiesForKeys:nil options:0 error:nil]) {
                [fm copyItemAtURL:file toURL:[docs URLByAppendingPathComponent:file.lastPathComponent] error:nil];
            }
        }
    }
    return paper_spike_main(argc, argv);
}
